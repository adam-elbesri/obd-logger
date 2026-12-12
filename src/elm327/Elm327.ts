import type { Transport } from '../transport/Transport';
import { debugLog } from '../util/log';
import { sleep } from '../util/emitter';
import {
  ResponseAccumulator,
  cleanLines,
  detectError,
  parseElmVersion,
  parseMode01,
  parseSupportedResponse,
  parseVin,
  parseVoltage,
  type ElmErrorCode,
} from './parser';
import { PSEUDO_BATTERY, decodePid, isSlowProtocol } from './pids';
import { decodeMonitors, parseDtcResponse, parseMode06, parseMode06Supported, type Mode06Result, type MonitorReport } from './dtc';

export type DtcMode = '03' | '07' | '0A';

export interface DtcReadout {
  mode: DtcMode;
  codes: string[];
  /** Erreur ELM (ex. NO DATA : souvent « aucun code » sur les anciens protocoles). */
  error: ElmErrorCode | null;
  lines: string[];
}

export interface Mode06Readout {
  /** true : format CAN (MID/TID), false : ancien format (TID/CID). */
  can: boolean;
  /** Identifiants annoncés ; vide si le véhicule ne gère pas le mode 06. */
  supported: number[];
  results: Mode06Result[];
  /** Échanges bruts, pour le panneau Debug et l'analyse manuelle. */
  raw: { command: string; lines: string[] }[];
  error: ElmErrorCode | null;
}

export type ElmFailure = 'TIMEOUT' | 'DISCONNECTED' | 'CANCELLED';

/** Échec « transport » d'une commande (pas de prompt reçu, lien coupé…). */
export class ElmError extends Error {
  constructor(
    readonly code: ElmFailure | ElmErrorCode,
    readonly command: string,
    message?: string,
  ) {
    super(message ?? `${command} : ${code}`);
    this.name = 'ElmError';
  }
}

export interface ElmResponse {
  command: string;
  /** Texte brut reçu avant le prompt. */
  raw: string;
  /** Lignes utiles (sans écho ni SEARCHING...). */
  lines: string[];
  /** Erreur ELM327 éventuelle (NO DATA, ?, CAN ERROR…). */
  error: ElmErrorCode | null;
  durationMs: number;
}

export interface SendOptions {
  timeoutMs?: number;
}

export interface ElmInfo {
  version: string | null;
  /** Libellé du protocole OBD détecté. */
  protocol: string | null;
  /** Lien lent (K-line ISO 9141 / KWP, J1850) : polling adapté. */
  slowLink: boolean;
  supportedPids: number[];
  vin: string | null;
}

interface Pending {
  command: string;
  timeoutMs: number;
  resolve: (r: ElmResponse) => void;
  reject: (e: ElmError) => void;
}

export const DEFAULT_TIMEOUT_MS = 2000;
export const RESET_TIMEOUT_MS = 5000;
/** La première requête OBD déclenche la recherche du protocole (ATSP0) : plusieurs secondes. */
export const FIRST_OBD_TIMEOUT_MS = 15000;
/** Après un timeout, on ignore ce qui arrive pendant ce délai pour ne pas décaler les réponses. */
const FLUSH_AFTER_TIMEOUT_MS = 300;

const PROTOCOLS: Record<string, string> = {
  '1': 'SAE J1850 PWM',
  '2': 'SAE J1850 VPW',
  '3': 'ISO 9141-2',
  '4': 'ISO 14230-4 KWP (init 5 bauds)',
  '5': 'ISO 14230-4 KWP (init rapide)',
  '6': 'ISO 15765-4 CAN (11 bits, 500 kb/s)',
  '7': 'ISO 15765-4 CAN (29 bits, 500 kb/s)',
  '8': 'ISO 15765-4 CAN (11 bits, 250 kb/s)',
  '9': 'ISO 15765-4 CAN (29 bits, 250 kb/s)',
  A: 'SAE J1939 CAN',
};

export function describeProtocol(dpn: string): string {
  // "A6" = protocole 6 choisi automatiquement.
  const m = /^A?([0-9A-C])$/i.exec(dpn.trim());
  if (!m) return dpn;
  return PROTOCOLS[m[1].toUpperCase()] ?? dpn;
}

/**
 * Pilote ELM327 : file de commandes stricte (une seule en vol), attente du
 * prompt `>`, timeouts, séquence d'initialisation et lecture des PIDs.
 */
export class Elm327 {
  private queue: Pending[] = [];
  private current: Pending | null = null;
  private currentStart = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private acc = new ResponseAccumulator();
  /** Tant que Date.now() < flushUntil, les données reçues sont jetées. */
  private flushUntil = 0;
  private pumping = false;
  private unsubscribe: () => void;
  private obdQueried = false;
  /** Protocole CAN détecté par ATDPN (null tant qu'inconnu). */
  private can: boolean | null = null;

  constructor(
    private readonly transport: Transport,
    private readonly defaultTimeoutMs = DEFAULT_TIMEOUT_MS,
  ) {
    this.unsubscribe = transport.onData((chunk) => this.onChunk(chunk));
  }

  /** Protocole CAN (true), ancien protocole (false) ou inconnu (null). */
  get isCan(): boolean | null {
    return this.can;
  }

  /** Nombre de commandes en attente (hors commande en vol). */
  get queueLength(): number {
    return this.queue.length;
  }

  /**
   * Met une commande en file. Résout avec la réponse (y compris si l'ELM répond
   * par une erreur comme NO DATA, cf. `error`) ; rejette en cas de timeout ou de coupure.
   */
  send(command: string, opts: SendOptions = {}): Promise<ElmResponse> {
    const cmd = command.trim().toUpperCase();
    return new Promise<ElmResponse>((resolve, reject) => {
      this.queue.push({ command: cmd, timeoutMs: opts.timeoutMs ?? this.defaultTimeoutMs, resolve, reject });
      void this.pump();
    });
  }

  private async pump(): Promise<void> {
    if (this.pumping || this.current) return;
    this.pumping = true;
    try {
      while (!this.current && this.queue.length > 0) {
        const wait = this.flushUntil - Date.now();
        if (wait > 0) await sleep(wait);
        const next = this.queue.shift();
        if (!next) break;
        this.current = next;
        this.currentStart = Date.now();
        this.acc.reset();
        this.timer = setTimeout(() => this.onTimeout(next), next.timeoutMs);
        try {
          await this.transport.write(next.command + '\r');
        } catch (err) {
          this.finish(next);
          next.reject(new ElmError('DISCONNECTED', next.command, (err as Error).message));
        }
      }
    } finally {
      this.pumping = false;
    }
  }

  private finish(p: Pending): boolean {
    if (this.current !== p) return false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.current = null;
    return true;
  }

  private onTimeout(p: Pending): void {
    if (!this.finish(p)) return;
    debugLog.warn(`Timeout ${p.command} (${p.timeoutMs} ms)`);
    // Une réponse tardive pourrait être prise pour celle de la commande suivante :
    // on vide le tampon et on ignore le trafic pendant un court instant.
    this.acc.reset();
    this.flushUntil = Date.now() + FLUSH_AFTER_TIMEOUT_MS;
    p.reject(new ElmError('TIMEOUT', p.command));
    void this.pump();
  }

  private onChunk(chunk: string): void {
    if (Date.now() < this.flushUntil) return;
    for (const raw of this.acc.push(chunk)) {
      const p = this.current;
      if (!p) {
        if (raw.trim()) debugLog.warn(`Réponse non sollicitée ignorée : ${raw.trim()}`);
        continue;
      }
      this.finish(p);
      const lines = cleanLines(raw, p.command);
      const isAt = p.command.startsWith('AT');
      // Pour les commandes AT, une réponse vide (ou OK) n'est pas une erreur.
      const error = isAt ? (lines.some((l) => l.trim() === '?') ? '?' : null) : detectError(lines);
      p.resolve({ command: p.command, raw, lines, error, durationMs: Date.now() - this.currentStart });
    }
    if (!this.current) void this.pump();
  }

  /** Annule la commande en cours et vide la file (ex. après une coupure BLE). */
  reset(reason: ElmFailure = 'CANCELLED'): void {
    const pending = [...(this.current ? [this.current] : []), ...this.queue];
    if (this.current) this.finish(this.current);
    this.queue = [];
    this.acc.reset();
    this.obdQueried = false;
    for (const p of pending) p.reject(new ElmError(reason, p.command));
  }

  dispose(): void {
    this.reset('DISCONNECTED');
    this.unsubscribe();
  }

  /**
   * Séquence d'initialisation standard puis découverte des PIDs supportés et du VIN.
   * @param readVin false pour une réinitialisation rapide après reconnexion.
   */
  async init(readVin = true): Promise<ElmInfo> {
    const atz = await this.send('ATZ', { timeoutMs: RESET_TIMEOUT_MS });
    const version = parseElmVersion(atz.lines);
    debugLog.info(`Interface : ${version ?? 'version inconnue'}`);

    for (const cmd of ['ATE0', 'ATL0', 'ATS0', 'ATH0', 'ATAT1', 'ATSP0']) {
      const r = await this.send(cmd);
      if (r.error) debugLog.warn(`${cmd} non supporté par ce clone (${r.error}), on continue.`);
    }

    const supportedPids = await this.discoverSupportedPids();

    let protocol: string | null = null;
    let slowLink = false;
    try {
      const r = await this.send('ATDPN');
      if (r.lines[0]) {
        protocol = describeProtocol(r.lines[0]);
        slowLink = isSlowProtocol(r.lines[0]);
        this.can = /^A?[6-9A-C]$/i.test(r.lines[0].trim());
      }
    } catch { /* optionnel */ }

    let vin: string | null = null;
    if (readVin) {
      try {
        // Le VIN est souvent absent (véhicules anciens) : on n'échoue jamais ici.
        const r = await this.send('0902', { timeoutMs: 5000 });
        vin = r.error ? null : parseVin(r.lines);
      } catch (err) {
        debugLog.info(`VIN non lu (${(err as Error).message})`);
      }
    }
    debugLog.info(
      `Protocole : ${protocol ?? '?'} — VIN : ${vin ?? 'indisponible'} — PIDs supportés : ` +
        supportedPids.map((p) => p.toString(16).padStart(2, '0').toUpperCase()).join(' '),
    );
    return { version, protocol, slowLink, supportedPids, vin };
  }

  /**
   * Interroge 0100, puis 0120 et 0140 si annoncés (bit du PID 0x20 / 0x40).
   * La première requête peut prendre plusieurs secondes (SEARCHING...).
   */
  async discoverSupportedPids(): Promise<number[]> {
    const supported = new Set<number>();
    for (const base of [0x00, 0x20, 0x40]) {
      if (base !== 0 && !supported.has(base)) break;
      const cmd = '01' + base.toString(16).padStart(2, '0').toUpperCase();
      const timeoutMs = this.obdQueried ? this.defaultTimeoutMs * 2 : FIRST_OBD_TIMEOUT_MS;
      const r = await this.send(cmd, { timeoutMs });
      this.obdQueried = true;
      if (r.error) {
        if (base === 0) {
          throw new ElmError(r.error, cmd, explainError(r.error));
        }
        break;
      }
      for (const p of parseSupportedResponse(r.lines, base)) supported.add(p);
    }
    return [...supported].sort((a, b) => a - b);
  }

  /**
   * Lit un PID mode 01. Renvoie la valeur décodée (premier ECU qui répond),
   * ou null avec le code d'erreur ELM. Rejette en cas de timeout/coupure.
   */
  async queryPid(pid: number): Promise<{ value: number | null; error: ElmErrorCode | null }> {
    if (pid === PSEUDO_BATTERY) {
      const r = await this.send('ATRV');
      const v = parseVoltage(r.lines);
      return v === null ? { value: null, error: r.error ?? 'NO DATA' } : { value: v, error: null };
    }
    const cmd = '01' + pid.toString(16).padStart(2, '0').toUpperCase();
    const r = await this.send(cmd);
    if (r.error) return { value: null, error: r.error };
    const data = parseMode01(r.lines, pid)[0];
    if (!data) return { value: null, error: 'NO DATA' };
    return { value: decodePid(pid, data), error: null };
  }
}

export const DIAG_TIMEOUT_MS = 5000;

/** Lit les codes défaut : 03 mémorisés, 07 en attente, 0A permanents. */
export async function readDtcs(elm: Elm327, mode: DtcMode): Promise<DtcReadout> {
  const r = await elm.send(mode, { timeoutMs: DIAG_TIMEOUT_MS });
  const codes = r.error ? [] : parseDtcResponse(r.lines, parseInt(mode, 16));
  debugLog.info(`Mode ${mode} : ${r.error ?? (codes.length ? codes.join(' ') : 'aucun code')}`);
  return { mode, codes, error: r.error, lines: r.lines };
}

export interface MonitorReadout {
  report: MonitorReport | null;
  error: ElmErrorCode | null;
  lines: string[];
}

/** Lit l'état des moniteurs (0101). */
export async function readMonitors(elm: Elm327): Promise<MonitorReadout> {
  const r = await elm.send('0101', { timeoutMs: DIAG_TIMEOUT_MS });
  const data = r.error ? undefined : parseMode01(r.lines, 0x01)[0];
  const report = data ? decodeMonitors(data) : null;
  return { report, error: r.error ?? (report ? null : 'NO DATA'), lines: r.lines };
}

/**
 * Mode 06 : découvre les identifiants supportés (06 00, 06 20…) puis lit chacun.
 * Sur les anciens protocoles le contenu dépend du constructeur ; les compteurs de
 * ratés par cylindre (MID A2…) n'existent qu'en CAN.
 */
export async function readMode06(elm: Elm327, maxIds = 40): Promise<Mode06Readout> {
  const can = elm.isCan ?? false;
  const raw: Mode06Readout['raw'] = [];
  const supported = new Set<number>();
  let error: ElmErrorCode | null = null;
  for (let base = 0; base <= 0xe0; base += 0x20) {
    if (base !== 0 && !supported.has(base)) break;
    const cmd = '06' + base.toString(16).padStart(2, '0').toUpperCase();
    const r = await elm.send(cmd, { timeoutMs: DIAG_TIMEOUT_MS });
    raw.push({ command: cmd, lines: r.lines });
    if (r.error) {
      if (base === 0) error = r.error;
      break;
    }
    for (const id of parseMode06Supported(r.lines, base)) supported.add(id);
  }
  const ids = [...supported].filter((id) => id % 0x20 !== 0).slice(0, maxIds);
  const results: Mode06Result[] = [];
  for (const id of ids) {
    const cmd = '06' + id.toString(16).padStart(2, '0').toUpperCase();
    const r = await elm.send(cmd, { timeoutMs: DIAG_TIMEOUT_MS });
    raw.push({ command: cmd, lines: r.lines });
    if (!r.error) results.push(...parseMode06(r.lines, id, can));
  }
  debugLog.info(
    `Mode 06 (${can ? 'CAN' : 'ancien format'}) : ` +
      (error ? error : `${ids.length} identifiant(s), ${results.length} résultat(s)`),
  );
  return { can, supported: [...supported].sort((a, b) => a - b), results, raw, error };
}

/** Message utilisateur pour les erreurs bloquantes à l'initialisation. */
export function explainError(code: ElmErrorCode | ElmFailure): string {
  switch (code) {
    case 'UNABLE TO CONNECT':
      return "L'ELM327 ne parvient pas à dialoguer avec le véhicule (UNABLE TO CONNECT). Contact mis ? Dongle bien enfoncé ?";
    case 'NO DATA':
      return 'Le véhicule ne répond pas (NO DATA). Mettez le contact ou démarrez le moteur.';
    case 'CAN ERROR':
    case 'BUS ERROR':
    case 'BUS INIT ERROR':
      return `Erreur de bus (${code}). Vérifiez le contact et le branchement du dongle.`;
    case 'TIMEOUT':
      return "Pas de réponse de l'interface (timeout).";
    default:
      return `Erreur ELM327 : ${code}`;
  }
}
