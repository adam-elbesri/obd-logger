import { db as defaultDb, type ObdDatabase, type Sample, type Session } from '../db/db';
import { ElmError, type Elm327 } from '../elm327/Elm327';
import { PIDS, PSEUDO_PIDS, effectiveDef, type PidDef } from '../elm327/pids';
import { Emitter, sleep } from '../util/emitter';
import { debugLog } from '../util/log';
import { computeStats } from './stats';
import { DIAGNOSTIC_BY_ID, diagnosticDefs, type DiagnosticId } from './diagnostics';
import { loadVehicle } from '../app/vehicle';

export interface SchedulerOptions {
  /** Lien lent (K-line) : applique les réglages `slowLink` des PIDs. */
  slowLink?: boolean;
  /**
   * Part maximale des requêtes consacrée aux PIDs lents (0..0,5).
   * 0,5 = au plus un lent entre deux rapides.
   */
  lowShare?: number;
}

/**
 * Ordonnanceur de polling : les PIDs « haute priorité » (régime, vitesse…) tournent en
 * boucle ; les PIDs lents sont insérés quand leur intervalle est écoulé, dans la limite
 * d'une part `lowShare` des requêtes (jamais deux lents de suite). Quand le lien est
 * saturé, le PID lent le plus en retard (relativement à son intervalle) passe en premier :
 * tous les PIDs lents ralentissent alors proportionnellement.
 */
export class PollScheduler {
  private readonly high: PidDef[];
  private readonly low: PidDef[];
  private readonly lastPolled = new Map<number, number>();
  private highIndex = 0;
  /**
   * Jetons de requêtes lentes : +ratio par requête rapide, −1 par requête lente.
   * Le plafond garde l'excédent (part exacte) sans permettre deux lents de suite.
   */
  private lowTokens = 1;
  private readonly tokenPerHigh: number;
  private readonly tokenCap: number;

  constructor(supported: readonly number[], defs: readonly PidDef[] = PIDS, opts: SchedulerOptions = {}) {
    const set = new Set(supported);
    const usable = defs.filter((d) => set.has(d.pid)).map((d) => effectiveDef(d, !!opts.slowLink));
    this.high = usable.filter((d) => d.priority === 'high');
    this.low = usable.filter((d) => d.priority === 'low');
    const share = Math.min(0.5, Math.max(0.05, opts.lowShare ?? (opts.slowLink ? 0.4 : 0.5)));
    this.tokenPerHigh = share / (1 - share);
    this.tokenCap = this.tokenPerHigh < 1 ? 1 + this.tokenPerHigh - 1e-9 : 1;
  }

  get pids(): number[] {
    return [...this.high, ...this.low].map((d) => d.pid);
  }

  get highPids(): number[] {
    return this.high.map((d) => d.pid);
  }

  /** Retire un PID du cycle (ex. NO DATA répétés). */
  remove(pid: number): void {
    for (const list of [this.high, this.low]) {
      const i = list.findIndex((d) => d.pid === pid);
      if (i >= 0) list.splice(i, 1);
    }
    if (this.highIndex >= this.high.length) this.highIndex = 0;
  }

  /** Prochain PID à interroger, ou null s'il n'y a rien à faire pour l'instant. */
  next(now: number): number | null {
    if (this.lowTokens >= 1 || this.high.length === 0) {
      let due: PidDef | null = null;
      let worst = 1; // ratio écoulé/intervalle ≥ 1 = dû
      for (const d of this.low) {
        const last = this.lastPolled.get(d.pid);
        const ratio = last === undefined ? Infinity : (now - last) / Math.max(1, d.intervalMs);
        if (ratio >= worst && (due === null || ratio > worst)) {
          worst = ratio;
          due = d;
        }
      }
      if (due) {
        this.lowTokens = Math.max(0, this.lowTokens - 1);
        this.lastPolled.set(due.pid, now);
        return due.pid;
      }
    }
    if (this.high.length === 0) return null;
    this.lowTokens = Math.min(this.tokenCap, this.lowTokens + this.tokenPerHigh);
    const d = this.high[this.highIndex];
    this.highIndex = (this.highIndex + 1) % this.high.length;
    this.lastPolled.set(d.pid, now);
    return d.pid;
  }
}

/**
 * Tampon d'échantillons écrit en base par lots (toutes les `intervalMs`),
 * avec mise à jour de la fin de session dans la même transaction : si l'onglet
 * est tué, on perd au pire le dernier lot.
 */
export class SampleWriter {
  private buffer: Sample[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private flushing: Promise<void> = Promise.resolve();
  written = 0;

  constructor(
    private readonly sessionId: number,
    private readonly database: ObdDatabase = defaultDb,
    private readonly intervalMs = 1000,
  ) {}

  start(): void {
    this.timer ??= setInterval(() => void this.flush(), this.intervalMs);
  }

  push(s: Sample): void {
    this.buffer.push(s);
  }

  get pending(): number {
    return this.buffer.length;
  }

  flush(): Promise<void> {
    // Les flush sont chaînés pour garder l'ordre et ne jamais se chevaucher.
    this.flushing = this.flushing.then(async () => {
      if (this.buffer.length === 0) return;
      const batch = this.buffer;
      this.buffer = [];
      const lastT = batch[batch.length - 1].t;
      try {
        await this.database.transaction('rw', this.database.samples, this.database.sessions, async () => {
          await this.database.samples.bulkAdd(batch);
          const s = await this.database.sessions.get(this.sessionId);
          if (s) {
            await this.database.sessions.update(this.sessionId, {
              end: Math.max(s.end, lastT),
              sampleCount: s.sampleCount + batch.length,
            });
          }
        });
        this.written += batch.length;
      } catch (err) {
        // On remet le lot en tête pour réessayer au prochain flush.
        this.buffer = batch.concat(this.buffer);
        debugLog.error(`Écriture en base échouée : ${(err as Error).message}`);
      }
    });
    return this.flushing;
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.flush();
  }
}

export interface LiveValue {
  pid: number;
  value: number;
  t: number;
}

export interface RecorderStatus {
  polling: boolean;
  sessionId: number | null;
  sessionStart: number | null;
  samples: number;
  /** Requêtes PID réussies par seconde (moyenne glissante). */
  rate: number;
  /** Mode diagnostic actif. */
  diagnostic: DiagnosticId | null;
}

const NO_DATA_LIMIT = 15;

/**
 * Boucle de polling + gestion de la session d'enregistrement.
 * Le polling tourne dès que l'ELM est prêt (affichage Live) ; les valeurs ne
 * sont écrites en base que si une session est active. Une coupure BLE met
 * le polling en pause sans fermer la session.
 */
export class Recorder {
  readonly values = new Emitter<LiveValue>();
  readonly statusChanged = new Emitter<RecorderStatus>();
  readonly latest = new Map<number, LiveValue>();

  private elm: Elm327 | null = null;
  private scheduler: PollScheduler | null = null;
  private loopId = 0;
  private writer: SampleWriter | null = null;
  private session: Session | null = null;
  private sessionSamples = 0;
  private noDataCount = new Map<number, number>();
  private rateWindow: number[] = [];
  private diagnostic: DiagnosticId | null = null;
  private pollConfig: { supported: readonly number[]; slowLink: boolean } | null = null;

  constructor(private readonly database: ObdDatabase = defaultDb) {
    if (typeof window !== 'undefined') {
      // Dernière chance d'écrire le lot en cours si l'onglet se ferme / passe en arrière-plan.
      const save = () => void this.writer?.flush();
      window.addEventListener('pagehide', save);
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') save();
      });
    }
  }

  get status(): RecorderStatus {
    const now = Date.now();
    this.rateWindow = this.rateWindow.filter((t) => now - t < 5000);
    return {
      polling: this.loopId > 0 && !!this.elm,
      sessionId: this.session?.id ?? null,
      sessionStart: this.session?.start ?? null,
      samples: this.sessionSamples,
      rate: this.rateWindow.length / 5,
      diagnostic: this.diagnostic,
    };
  }

  get recording(): boolean {
    return !!this.session;
  }

  get polledPids(): number[] {
    return this.scheduler?.pids ?? [];
  }

  /** Démarre (ou redémarre après reconnexion) la boucle de polling. */
  startPolling(elm: Elm327, supportedPids: readonly number[], slowLink = false): void {
    this.stopPolling();
    this.elm = elm;
    this.pollConfig = { supported: supportedPids, slowLink };
    // Les pseudo-PIDs (ATRV) sont lus par l'ELM lui-même : toujours disponibles.
    const preset = this.diagnostic ? DIAGNOSTIC_BY_ID.get(this.diagnostic) : undefined;
    this.scheduler = preset
      ? new PollScheduler([...supportedPids, ...PSEUDO_PIDS], diagnosticDefs(preset), { lowShare: preset.lowShare ?? 0.15 })
      : new PollScheduler([...supportedPids, ...PSEUDO_PIDS], PIDS, { slowLink });
    if (preset) debugLog.info(`Mode diagnostic : ${preset.name}`);
    this.noDataCount.clear();
    const fmt = (ps: number[]) => ps.map((p) => PIDS.find((d) => d.pid === p)?.code ?? p.toString(16)).join(' ');
    debugLog.info(
      `Polling${slowLink ? ' (lien lent : seuls ' + fmt(this.scheduler.highPids) + ' en priorité haute)' : ''} : ` +
        (fmt(this.scheduler.pids) || '(aucun PID)'),
    );
    const id = ++this.loopId;
    void this.loop(id);
    this.statusChanged.emit(this.status);
  }

  /** Active (ou désactive avec null) un mode diagnostic ; relance le polling si actif. */
  async setDiagnostic(id: DiagnosticId | null): Promise<void> {
    if (id === this.diagnostic) return;
    this.diagnostic = id;
    const s = this.session;
    if (id && s?.id !== undefined && !s.diagnostics?.includes(id)) {
      s.diagnostics = [...(s.diagnostics ?? []), id];
      await this.database.sessions.update(s.id, { diagnostics: s.diagnostics });
    }
    if (this.elm && this.pollConfig) this.startPolling(this.elm, this.pollConfig.supported, this.pollConfig.slowLink);
    else this.statusChanged.emit(this.status);
  }

  stopPolling(): void {
    this.loopId++;
    this.elm = null;
    this.statusChanged.emit(this.status);
  }

  private async loop(id: number): Promise<void> {
    let consecutiveTimeouts = 0;
    while (id === this.loopId && this.elm && this.scheduler) {
      const pid = this.scheduler.next(Date.now());
      if (pid === null) {
        await sleep(200);
        continue;
      }
      try {
        const { value, error } = await this.elm.queryPid(pid);
        if (id !== this.loopId) return;
        consecutiveTimeouts = 0;
        if (value !== null) {
          this.noDataCount.set(pid, 0);
          this.record(pid, value, Date.now());
        } else {
          const n = (this.noDataCount.get(pid) ?? 0) + 1;
          this.noDataCount.set(pid, n);
          if (n === NO_DATA_LIMIT) {
            debugLog.warn(`PID ${pid.toString(16).toUpperCase()} : ${error} ×${n}, retiré du polling.`);
            this.scheduler.remove(pid);
          }
          // Contact coupé, bus muet… : on ralentit pour ne pas saturer.
          if (error === 'UNABLE TO CONNECT' || error === 'CAN ERROR' || error === 'BUS ERROR') await sleep(1000);
        }
      } catch (err) {
        if (id !== this.loopId) return;
        const code = err instanceof ElmError ? err.code : 'ERROR';
        if (code === 'DISCONNECTED' || code === 'CANCELLED') {
          await sleep(500);
          continue;
        }
        consecutiveTimeouts++;
        if (consecutiveTimeouts % 5 === 0) {
          debugLog.warn(`${consecutiveTimeouts} timeouts consécutifs — véhicule coupé ou lien instable ?`);
          await sleep(1000);
        }
      }
    }
  }

  private record(pid: number, value: number, t: number): void {
    const v: LiveValue = { pid, value, t };
    this.latest.set(pid, v);
    this.rateWindow.push(t);
    if (this.rateWindow.length > 200) this.rateWindow.splice(0, this.rateWindow.length - 200);
    if (this.session?.id !== undefined && this.writer) {
      this.writer.push({ sessionId: this.session.id, t, pid, value });
      this.sessionSamples++;
    }
    this.values.emit(v);
  }

  /**
   * Événement saisi par l'utilisateur (ex. odeur signalée) : enregistré comme un
   * échantillon, uniquement pendant une session. Renvoie false hors enregistrement.
   */
  addEvent(pid: number, value: number): boolean {
    if (!this.session) return false;
    this.record(pid, value, Date.now());
    debugLog.info(`Événement ${pid.toString(16)} = ${value}`);
    return true;
  }

  async startSession(meta: Pick<Session, 'vin' | 'protocol' | 'supportedPids'>): Promise<number> {
    if (this.session) throw new Error('Un enregistrement est déjà en cours.');
    const now = Date.now();
    const session: Session = {
      start: now,
      end: now,
      closed: false,
      vin: meta.vin,
      protocol: meta.protocol,
      supportedPids: [...meta.supportedPids],
      notes: '',
      sampleCount: 0,
      dropouts: 0,
      diagnostics: this.diagnostic ? [this.diagnostic] : [],
    };
    session.id = await this.database.sessions.add(session);
    this.session = session;
    this.sessionSamples = 0;
    this.writer = new SampleWriter(session.id, this.database);
    this.writer.start();
    debugLog.info(`Enregistrement démarré (session #${session.id}).`);
    this.statusChanged.emit(this.status);
    return session.id;
  }

  /** Comptabilise une coupure du lien dans la session active. */
  async noteDropout(): Promise<void> {
    const s = this.session;
    if (!s?.id) return;
    s.dropouts++;
    await this.database.sessions.update(s.id, { dropouts: s.dropouts });
  }

  /** Met à jour les métadonnées connues après coup (ex. VIN lu après reconnexion). */
  async updateSessionMeta(meta: Partial<Pick<Session, 'vin' | 'protocol'>>): Promise<void> {
    const s = this.session;
    if (!s?.id) return;
    Object.assign(s, meta);
    await this.database.sessions.update(s.id, meta);
  }

  async stopSession(): Promise<number | null> {
    const s = this.session;
    const writer = this.writer;
    if (!s?.id || !writer) return null;
    this.session = null;
    this.writer = null;
    await writer.stop();
    await finalizeSession(s.id, this.database);
    debugLog.info(`Enregistrement arrêté (session #${s.id}, ${writer.written} échantillons).`);
    this.statusChanged.emit(this.status);
    return s.id;
  }
}

/** Calcule et enregistre les statistiques d'une session, et la marque fermée. */
export async function finalizeSession(id: number, database: ObdDatabase = defaultDb): Promise<void> {
  const s = await database.sessions.get(id);
  if (!s) return;
  const samples = await database.samplesOf(id);
  const end = samples.length ? Math.max(s.end, samples[samples.length - 1].t) : s.end;
  await database.sessions.update(id, {
    closed: true,
    end,
    sampleCount: samples.length,
    stats: computeStats(samples, s.start, end, typeof localStorage === 'undefined' ? undefined : loadVehicle()),
  });
}

/**
 * Au démarrage : clôt les sessions restées ouvertes (onglet fermé brutalement,
 * crash). Leurs données déjà écrites sont conservées.
 */
export async function recoverInterruptedSessions(database: ObdDatabase = defaultDb): Promise<number> {
  const open = await database.sessions.filter((s) => !s.closed).toArray();
  for (const s of open) {
    if (s.id === undefined) continue;
    await finalizeSession(s.id, database);
    if (!s.notes) await database.sessions.update(s.id, { notes: 'Enregistrement interrompu (onglet fermé).' });
  }
  return open.length;
}
