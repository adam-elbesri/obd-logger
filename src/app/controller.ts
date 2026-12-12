import {
  Elm327, ElmError, explainError, readDtcs, readMode06, readMonitors,
  type DtcMode, type DtcReadout, type ElmInfo, type ElmResponse, type Mode06Readout, type MonitorReadout,
} from '../elm327/Elm327';
import { Recorder, recoverInterruptedSessions } from '../recorder/Recorder';
import { BleTransport } from '../transport/BleTransport';
import { SimulatorTransport } from '../transport/SimulatorTransport';
import type { Transport } from '../transport/Transport';
import { Emitter, sleep } from '../util/emitter';
import { debugLog } from '../util/log';
import { WakeLockKeeper } from '../util/wakeLock';

export type Phase = 'idle' | 'connecting' | 'initializing' | 'ready' | 'reconnecting' | 'error';

export interface AppState {
  phase: Phase;
  kind: 'ble' | 'simulator' | null;
  deviceName: string | null;
  info: ElmInfo | null;
  error: string | null;
}

/**
 * Orchestration : transport → ELM327 → enregistreur.
 * Gère aussi la reprise après coupure : l'ELM est réinitialisé, le polling
 * redémarre et la session d'enregistrement en cours continue.
 */
export class AppController {
  readonly recorder = new Recorder();
  readonly changed = new Emitter<AppState>();
  readonly wakeLock = new WakeLockKeeper();
  private transport: Transport | null = null;
  private elm: Elm327 | null = null;
  private unsubs: (() => void)[] = [];
  private _state: AppState = { phase: 'idle', kind: null, deviceName: null, info: null, error: null };

  get state(): AppState { return this._state; }

  get isSimulator(): boolean { return this.transport?.kind === 'simulator'; }

  private set(patch: Partial<AppState>) {
    this._state = { ...this._state, ...patch };
    this.changed.emit(this._state);
  }

  async boot(): Promise<void> {
    const n = await recoverInterruptedSessions();
    if (n) debugLog.warn(`${n} session(s) interrompue(s) récupérée(s).`);
  }

  /**
   * @param option BLE : lister tous les appareils ; simulateur : profil K-line « Peugeot 107 ».
   */
  async connect(kind: 'ble' | 'simulator', option = false): Promise<void> {
    if (this.transport) await this.disconnect();
    const t: Transport =
      kind === 'ble' ? new BleTransport({ acceptAllDevices: option }) : new SimulatorTransport({ kline: option });
    this.transport = t;
    this.set({ phase: 'connecting', kind, deviceName: null, info: null, error: null });
    this.unsubs = [
      t.onDisconnect((reason) => this.onLinkLost(reason)),
      t.onReconnect(() => void this.onLinkBack()),
      t.onStateChange((s) => {
        // Fin définitive (reconnexion abandonnée) : on revient à l'état initial.
        if (s === 'disconnected' && this.transport === t && this._state.phase !== 'idle') void this.disconnect();
      }),
    ];
    try {
      await t.connect();
      this.set({ deviceName: t.deviceName, phase: 'initializing' });
      this.elm = new Elm327(t);
      const info = await this.elm.init();
      this.set({ phase: 'ready', info });
      this.recorder.startPolling(this.elm, info.supportedPids, info.slowLink);
    } catch (err) {
      const msg = describeError(err);
      debugLog.error(`Connexion échouée : ${msg}`);
      await this.teardown();
      this.set({ phase: 'error', error: msg });
    }
  }

  private onLinkLost(reason: string) {
    debugLog.warn(`Lien perdu (${reason}) — reprise automatique, la session continue.`);
    this.recorder.stopPolling();
    this.elm?.reset('DISCONNECTED');
    this.set({ phase: 'reconnecting' });
    if (this.recorder.recording) void this.recorder.noteDropout();
  }

  private async onLinkBack(): Promise<void> {
    const elm = this.elm;
    const t = this.transport;
    if (!elm || !t) return;
    this.set({ phase: 'initializing' });
    // Réinitialise l'ELM (le dongle a pu redémarrer). On réessaie tant que le lien tient.
    for (let attempt = 1; this.transport === t && t.state === 'connected'; attempt++) {
      try {
        const known = this._state.info;
        const info = await elm.init(!known?.vin);
        const merged: ElmInfo = {
          ...info,
          vin: info.vin ?? known?.vin ?? null,
          supportedPids: info.supportedPids.length ? info.supportedPids : known?.supportedPids ?? [],
        };
        this.set({ phase: 'ready', info: merged });
        if (merged.vin && !known?.vin) await this.recorder.updateSessionMeta({ vin: merged.vin });
        this.recorder.startPolling(elm, merged.supportedPids, merged.slowLink);
        return;
      } catch (err) {
        debugLog.warn(`Réinitialisation après reconnexion échouée (${describeError(err)}), nouvel essai…`);
        await sleep(Math.min(10_000, 1000 * attempt));
      }
    }
  }

  private async teardown(): Promise<void> {
    this.recorder.stopPolling();
    this.elm?.dispose();
    this.elm = null;
    for (const u of this.unsubs) u();
    this.unsubs = [];
    const t = this.transport;
    this.transport = null;
    if (t) {
      try { await t.disconnect(); } catch { /* déjà fermé */ }
    }
  }

  async disconnect(): Promise<void> {
    if (this.recorder.recording) await this.stopRecording();
    await this.teardown();
    this.set({ phase: 'idle', kind: null, deviceName: null, info: null });
  }

  async startRecording(): Promise<number> {
    const info = this._state.info;
    const id = await this.recorder.startSession({
      vin: info?.vin ?? null,
      protocol: info?.protocol ?? null,
      supportedPids: info?.supportedPids ?? [],
    });
    await this.wakeLock.enable();
    this.changed.emit(this._state);
    return id;
  }

  async stopRecording(): Promise<number | null> {
    const id = await this.recorder.stopSession();
    await this.wakeLock.disable();
    this.changed.emit(this._state);
    return id;
  }

  /** Commande manuelle (panneau Debug), insérée dans la file entre deux requêtes de polling. */
  async sendManual(cmd: string): Promise<ElmResponse> {
    if (!this.elm) throw new Error('Non connecté.');
    return this.elm.send(cmd, { timeoutMs: 5000 });
  }

  /** Lecture des codes défaut (03 mémorisés, 07 en attente, 0A permanents). */
  async readDtcs(mode: DtcMode): Promise<DtcReadout> {
    if (!this.elm || this._state.phase !== 'ready') throw new Error('Non connecté.');
    return readDtcs(this.elm, mode);
  }

  /** État des moniteurs (0101). */
  async readMonitors(): Promise<MonitorReadout> {
    if (!this.elm || this._state.phase !== 'ready') throw new Error('Non connecté.');
    return readMonitors(this.elm);
  }

  /** Résultats des tests embarqués (mode 06). */
  async readMode06(): Promise<Mode06Readout> {
    if (!this.elm || this._state.phase !== 'ready') throw new Error('Non connecté.');
    return readMode06(this.elm);
  }

  /** Simulateur uniquement : coupure + reconnexion pour tester la reprise. */
  async simulateDropout(): Promise<void> {
    if (this.transport instanceof SimulatorTransport) await this.transport.simulateDropout();
  }
}

export function describeError(err: unknown): string {
  if (err instanceof ElmError) {
    // Message par défaut « CMD : CODE » → message explicatif ; sinon on garde le message précis.
    return err.message === `${err.command} : ${err.code}` ? explainError(err.code) : err.message;
  }
  if (err instanceof DOMException) {
    if (err.name === 'NotFoundError') return 'Aucun appareil sélectionné (sélecteur annulé).';
    if (err.name === 'SecurityError') return 'Web Bluetooth refusé : la page doit être servie en HTTPS ou sur localhost.';
    if (err.name === 'NetworkError') return `Connexion GATT impossible (${err.message}). Dongle alimenté et à portée ? Déjà connecté à un autre appareil ?`;
  }
  return err instanceof Error ? err.message : String(err);
}
