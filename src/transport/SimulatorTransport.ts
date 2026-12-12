import { Emitter, sleep } from '../util/emitter';
import { debugLog, visible } from '../util/log';
import type { Transport, TransportState } from './Transport';
import { AFR_GASOLINE, GASOLINE_DENSITY_G_PER_L } from '../elm327/pids';

/**
 * Modèle de véhicule simplifié (essence 1,6 L, boîte manuelle 6 rapports) :
 * alternance d'arrêts, d'accélérations et de phases de croisière,
 * montée en température progressive du moteur.
 */
export class SimVehicle {
  speed = 0; // km/h
  rpm = 0;
  throttle = 0; // %
  load = 0; // %
  map = 101; // kPa
  maf = 0; // g/s
  ambient = 17;
  coolant: number;
  iat: number;
  fuel = 63; // %
  voltage = 12.6;
  /** Correction court terme (%) et sonde amont (V) : oscillation de la boucle fermée. */
  stft = 0;
  o2 = 0.45;
  advance = 10;
  private target = 0;
  private phaseEnd = 0;
  private last: number;
  private readonly startedAt: number;

  // tr/min par km/h pour chaque rapport
  private static readonly GEAR_RATIO = [125, 72, 50, 38, 31, 26];
  private static readonly GEAR_UP_KMH = [18, 32, 52, 72, 95];

  constructor(now: number, private readonly rand: () => number = Math.random) {
    this.last = now;
    this.startedAt = now;
    this.coolant = this.ambient + 3;
    this.iat = this.ambient + 4;
    this.phaseEnd = now + 4000; // ralenti au démarrage
  }

  update(now: number): void {
    let dt = (now - this.last) / 1000;
    if (dt <= 0) return;
    // On intègre par pas de 100 ms au plus pour rester stable.
    while (dt > 0) {
      const step = Math.min(dt, 0.1);
      this.step(step, this.last + step * 1000);
      this.last += step * 1000;
      dt -= step;
    }
  }

  private step(dt: number, now: number): void {
    const r = this.rand;
    if (now >= this.phaseEnd) {
      // Nouvelle consigne : arrêt (feu), ville, route, voie rapide.
      const choices = [0, 30, 50, 50, 70, 90, 110, 130];
      this.target = choices[Math.floor(r() * choices.length)];
      this.phaseEnd = now + (this.target === 0 ? 6000 + r() * 10000 : 15000 + r() * 30000);
    }

    // Accélération limitée (m/s²) : franche à l'accélération, plus forte au freinage.
    const err = this.target + (this.target > 0 ? Math.sin(now / 3000) * 2 : 0) - this.speed;
    const accel = Math.max(-3.5, Math.min(2.2 - this.speed / 120, err * 0.35));
    this.speed = Math.max(0, this.speed + accel * 3.6 * dt);
    if (this.target === 0 && this.speed < 1.5 && accel < 0) this.speed = 0;

    // Papillon : fort en accélération, faible en croisière, nul en décélération.
    let throttle: number;
    if (accel > 0.15) throttle = 18 + accel * 22 + this.speed * 0.12;
    else if (accel < -0.3) throttle = 0;
    else throttle = this.speed > 1 ? 7 + this.speed * 0.11 : 0;
    this.throttle = this.lerp(this.throttle, Math.min(100, throttle), dt * 4);

    // Régime : ralenti (plus haut à froid) ou rapport engagé selon la vitesse.
    const coldIdle = 800 + Math.max(0, 60 - this.coolant) * 6;
    let rpm: number;
    if (this.speed < 6) rpm = coldIdle + this.throttle * 15;
    else {
      let gear = 0;
      while (gear < 5 && this.speed > SimVehicle.GEAR_UP_KMH[gear]) gear++;
      rpm = Math.max(coldIdle, this.speed * SimVehicle.GEAR_RATIO[gear]);
    }
    this.rpm = this.lerp(this.rpm, rpm, dt * 5) + (r() - 0.5) * 12;

    this.load = Math.min(100, accel < -0.3 && this.speed > 10 ? 4 : 17 + this.throttle * 0.85);
    this.map = Math.min(101, 26 + this.load * 0.75 + (r() - 0.5) * 1.5);
    // MAF ≈ cylindrée × régime/2 × densité de l'air × remplissage
    const displacementL = 1.6;
    const airDensity = 1.2 * (293 / (273 + this.iat));
    this.maf = Math.max(0.5, (this.rpm / 120) * displacementL * (this.map / 101) * airDensity * 0.85);

    // Thermique : le liquide tend vers ~90 °C (thermostat), plus vite sous charge.
    const tau = 240 - this.load;
    this.coolant += ((90 + this.load * 0.03 - this.coolant) / tau) * dt;
    const iatTarget = this.ambient + 6 + (this.speed < 15 ? 12 : 2) + (this.coolant - this.ambient) * 0.08;
    this.iat = this.lerp(this.iat, iatTarget, dt / 40);

    // Carburant consommé (réservoir de 50 L) — accéléré ×20 pour voir l'évolution.
    const lph = (this.maf * 3600) / (AFR_GASOLINE * GASOLINE_DENSITY_G_PER_L);
    this.fuel = Math.max(0, this.fuel - ((lph / 3600) * dt * 100 * 20) / 50);
    const phase = Math.sin(now / 450);
    this.o2 = this.load < 10 && this.speed > 10 ? 0.05 : phase > 0 ? 0.75 + r() * 0.1 : 0.15 + r() * 0.1;
    this.stft = phase * 4 + (r() - 0.5);
    this.advance = 8 + this.rpm / 250 - this.load / 6;
    this.voltage = this.rpm > 400 ? 14.1 + Math.sin((now - this.startedAt) / 7000) * 0.15 + (r() - 0.5) * 0.04 : 12.5;
  }

  private lerp(a: number, b: number, k: number): number {
    return a + (b - a) * Math.min(1, Math.max(0, k));
  }
}

// --- Faux ELM327 ------------------------------------------------------------

/** PIDs annoncés par l'ECU moteur simulé (0x20 et 0x40 annoncent les plages suivantes). */
const ENGINE_PIDS = [
  0x01, 0x03, 0x04, 0x05, 0x06, 0x07, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f, 0x10, 0x11, 0x13, 0x14, 0x15, 0x1c, 0x20, 0x21,
  0x2f, 0x40, 0x42, 0x46,
];
/** PIDs annoncés par une Peugeot 107 essence 2010 (relevé réel, ISO 9141-2) : ni MAF ni plage 0x41+. */
const KLINE_107_PIDS = [0x01, 0x03, 0x04, 0x05, 0x06, 0x07, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f, 0x11, 0x13, 0x14, 0x15, 0x1c, 0x20, 0x21];
/** Second ECU (boîte auto) : prouve la gestion des réponses multi-ECU sur 0100. */
const TCU_PIDS = [0x01, 0x0c, 0x0d];
export const SIM_VIN = 'VF7SIMULATOR00001';

export function bitmaskFor(pids: readonly number[], base: number): number[] {
  const out = [0, 0, 0, 0];
  for (const p of pids) {
    const i = p - base - 1;
    if (i >= 0 && i < 32) out[i >> 3] |= 0x80 >> (i & 7);
  }
  return out;
}

const hex = (b: number) => b.toString(16).padStart(2, '0').toUpperCase();
const clampByte = (v: number) => Math.max(0, Math.min(255, Math.round(v)));

export interface SimulatorOptions {
  /** Latence de réponse min/max (ms). */
  minLatencyMs?: number;
  maxLatencyMs?: number;
  /** Probabilité de NO DATA aléatoire sur une requête PID. */
  noDataRate?: number;
  /** Découpe la réponse en fragments aléatoires (comme le BLE). */
  fragment?: boolean;
  rand?: () => number;
  now?: () => number;
  /**
   * Profil « Peugeot 107 » : K-line ISO 9141-2 lente (180–260 ms par requête), PIDs
   * de la 107, pas de MAF, pas de VIN, un seul ECU.
   */
  kline?: boolean;
}

/**
 * Faux dongle ELM327 : même interface que le BLE, répond aux commandes AT et
 * mode 01/09 avec latence, fragmentation et prompt `>`.
 */
export class SimulatorTransport implements Transport {
  readonly kind = 'simulator' as const;
  readonly deviceName: string;
  private readonly enginePids: number[];
  private _state: TransportState = 'disconnected';
  private inBuf = '';
  private vehicle: SimVehicle | null = null;
  private echo = true;
  private spaces = true;
  private linefeeds = true;
  private headers = false;
  private searched = false;
  private dropped = false;
  private readonly opts: Required<SimulatorOptions>;

  private readonly data = new Emitter<string>();
  private readonly lost = new Emitter<string>();
  private readonly back = new Emitter<void>();
  private readonly stateEm = new Emitter<TransportState>();

  constructor(options: SimulatorOptions = {}) {
    const k = !!options.kline;
    this.deviceName = k ? 'Simulateur ELM327 (K-line, profil 107)' : 'Simulateur ELM327';
    this.enginePids = k ? KLINE_107_PIDS : ENGINE_PIDS;
    this.opts = {
      kline: k,
      minLatencyMs: k ? 180 : 30,
      maxLatencyMs: k ? 260 : 80,
      noDataRate: 0.005,
      fragment: true,
      rand: Math.random,
      now: Date.now,
      ...options,
    };
  }

  get state(): TransportState { return this._state; }
  onData(cb: (chunk: string) => void) { return this.data.on(cb); }
  onDisconnect(cb: (reason: string) => void) { return this.lost.on(cb); }
  onReconnect(cb: () => void) { return this.back.on(cb); }
  onStateChange(cb: (s: TransportState) => void) { return this.stateEm.on(cb); }

  private setState(s: TransportState) {
    if (s === this._state) return;
    this._state = s;
    this.stateEm.emit(s);
  }

  async connect(): Promise<void> {
    this.setState('connecting');
    await sleep(300);
    this.vehicle = new SimVehicle(this.opts.now(), this.opts.rand);
    this.resetSettings();
    this.searched = false;
    debugLog.info('Simulateur connecté (services/caractéristiques fictifs : fff0 / fff1 notify / fff2 write).');
    this.setState('connected');
  }

  async disconnect(): Promise<void> {
    this.vehicle = null;
    this.setState('disconnected');
    debugLog.info('Simulateur déconnecté.');
  }

  /** Simule une coupure BLE suivie d'une reconnexion automatique (test de reprise). */
  async simulateDropout(durationMs = 3000): Promise<void> {
    if (this._state !== 'connected') return;
    this.dropped = true;
    debugLog.warn('Simulateur : coupure du lien simulée.');
    this.lost.emit('simulated');
    this.setState('reconnecting');
    await sleep(durationMs);
    if ((this._state as TransportState) !== 'reconnecting') return; // déconnexion pendant la coupure
    this.dropped = false;
    this.inBuf = '';
    debugLog.info('Simulateur : lien rétabli.');
    this.setState('connected');
    this.back.emit();
  }

  private resetSettings() {
    this.echo = true;
    this.spaces = true;
    this.linefeeds = true;
    this.headers = false;
  }

  async write(data: string): Promise<void> {
    if (this._state !== 'connected' || this.dropped) throw new Error('Non connecté.');
    debugLog.add('tx', visible(data));
    this.inBuf += data;
    let idx: number;
    while ((idx = this.inBuf.indexOf('\r')) >= 0) {
      const cmd = this.inBuf.slice(0, idx);
      this.inBuf = this.inBuf.slice(idx + 1);
      void this.handle(cmd);
    }
  }

  private async handle(rawCmd: string): Promise<void> {
    const cmd = rawCmd.replace(/\s+/g, '').toUpperCase();
    const { minLatencyMs, maxLatencyMs, rand } = this.opts;
    let latency = minLatencyMs + rand() * (maxLatencyMs - minLatencyMs);
    const eol = this.linefeeds ? '\r\n' : '\r';
    let out = this.echo ? rawCmd + '\r' : '';

    if (cmd === 'ATZ') {
      latency = 600;
      this.resetSettings();
      this.searched = false;
      out = (this.echo ? rawCmd + '\r' : '') + '\r\rELM327 v1.5\r\r>';
      await this.emitDelayed(out, latency);
      return;
    }

    let lines: string[];
    let pre = '';
    if (cmd.startsWith('AT')) {
      lines = this.handleAt(cmd.slice(2));
    } else if (/^[0-9A-F]+$/.test(cmd) && cmd.length >= 2) {
      if (!this.searched) {
        // Premier échange OBD après ATSP0 : recherche du protocole.
        pre = 'SEARCHING...' + eol;
        latency += 1200;
        this.searched = true;
      }
      lines = this.handleObd(cmd);
    } else {
      lines = ['?'];
    }
    out += pre + lines.map((l) => l + eol).join('') + eol + '>';
    await this.emitDelayed(out, latency);
  }

  private handleAt(at: string): string[] {
    const on = (s: string) => s.endsWith('1');
    if (at === 'I') return ['ELM327 v1.5'];
    if (at === '@1') return ['OBDII to RS232 Interpreter'];
    if (at === 'RV') return [`${(this.vehicle?.voltage ?? 12.4).toFixed(1)}V`];
    const k = this.opts.kline;
    if (at === 'DPN') return [this.searched ? (k ? 'A3' : 'A6') : 'A0'];
    if (at === 'DP') return [this.searched ? (k ? 'AUTO, ISO 9141-2' : 'AUTO, ISO 15765-4 (CAN 11/500)') : 'AUTO'];
    if (/^E[01]$/.test(at)) { this.echo = on(at); return ['OK']; }
    if (/^L[01]$/.test(at)) { this.linefeeds = on(at); return ['OK']; }
    if (/^S[01]$/.test(at)) { this.spaces = on(at); return ['OK']; }
    if (/^H[01]$/.test(at)) { this.headers = on(at); return ['OK']; }
    if (/^(AT[012]|SP[0-9A-C]|D|WS|ST[0-9A-F]{2}|M[01])$/.test(at)) return ['OK'];
    return ['?'];
  }

  private fmt(bytes: number[], header = '7E8'): string {
    const sep = this.spaces ? ' ' : '';
    const body = bytes.map(hex).join(sep);
    return this.headers ? `${header}${sep}${hex(bytes.length)}${sep}${body}` : body;
  }

  private handleObd(cmd: string): string[] {
    const v = this.vehicle;
    if (!v) return ['UNABLE TO CONNECT'];
    v.update(this.opts.now());
    const mode = cmd.slice(0, 2);
    const pid = parseInt(cmd.slice(2, 4), 16);

    if (mode === '09' && pid === 0x02 && !this.opts.kline) {
      // VIN en multi-trames ISO-TP (format affiché par l'ELM327 avec ATH0).
      const bytes = [0x49, 0x02, 0x01, ...[...SIM_VIN].map((c) => c.charCodeAt(0))];
      const frames: string[] = ['014'];
      frames.push('0: ' + this.fmt(bytes.slice(0, 6)));
      for (let i = 6, n = 1; i < bytes.length; i += 7, n++) frames.push(`${n}: ` + this.fmt(bytes.slice(i, i + 7)));
      return this.spaces ? frames : frames.map((f) => f.replace(/\s/g, ''));
    }
    if (mode === '03' || mode === '07' || mode === '0A') return this.dtcLines(mode);
    if (mode === '06' && !Number.isNaN(pid)) return this.mode06Lines(pid);
    if (mode !== '01' || Number.isNaN(pid)) return ['NO DATA'];

    if (pid === 0x00 || pid === 0x20 || pid === 0x40 || pid === 0x60) {
      const lines: string[] = [];
      // Une plage n'est interrogeable que si la précédente l'annonce (bit 0x20, 0x40…).
      if (pid === 0 || this.enginePids.includes(pid)) {
        lines.push(this.fmt([0x41, pid, ...bitmaskFor(this.enginePids, pid)]));
      }
      if (pid === 0x00 && !this.opts.kline) lines.push(this.fmt([0x41, 0x00, ...bitmaskFor(TCU_PIDS, 0)], '7E9'));
      return lines.length ? lines : ['NO DATA'];
    }
    if (!this.enginePids.includes(pid)) return ['NO DATA'];
    if (this.opts.rand() < this.opts.noDataRate) return ['NO DATA'];

    const data = this.encode(pid, v);
    if (!data) return ['NO DATA'];
    return [this.fmt([0x41, pid, ...data])];
  }

  /** Message en trames ISO-TP telles qu'affichées par l'ELM327 avec ATH0 (CAN). */
  private isoTp(bytes: number[]): string[] {
    if (bytes.length <= 7) return [this.fmt(bytes)];
    const frames = [bytes.length.toString(16).padStart(3, '0').toUpperCase()];
    frames.push('0: ' + this.fmt(bytes.slice(0, 6)));
    for (let i = 6, n = 1; i < bytes.length; i += 7, n++) frames.push(`${n.toString(16).toUpperCase()}: ` + this.fmt(bytes.slice(i, i + 7)));
    return this.spaces ? frames : frames.map((f) => f.replace(/\s/g, ''));
  }

  /** Aucun code mémorisé (cohérent avec 0101), P0301 en attente. */
  private dtcLines(mode: string): string[] {
    const service = parseInt(mode, 16) + 0x40;
    const codes = mode === '07' ? [[0x03, 0x01]] : [];
    if (this.opts.kline) {
      if (mode === '0A') return ['NO DATA'];
      const padded = [...codes.flat(), 0, 0, 0, 0, 0, 0].slice(0, 6);
      return [this.fmt([service, ...padded])];
    }
    return this.isoTp([service, codes.length, ...codes.flat()]);
  }

  private mode06Lines(id: number): string[] {
    if (this.opts.kline) {
      // Ancien format : 46 TID CID V V L L (bit 7 de CID = limite minimale).
      const tests: Record<number, number[]> = {
        0x01: [0x01, 0x00, 0x96, 0x00, 0xc8], // seuil riche → pauvre ≤ max
        0x02: [0x81, 0x00, 0x64, 0x00, 0x32], // seuil pauvre → riche ≥ min
        0x03: [0x01, 0x00, 0x2a, 0x00, 0x50],
      };
      if (id === 0x00) return [this.fmt([0x46, 0x00, ...bitmaskFor([0x01, 0x02, 0x03], 0)])];
      const t = tests[id];
      return t ? [this.fmt([0x46, id, ...t])] : ['NO DATA'];
    }
    const mids = [0x01, 0x20, 0x21, 0x40, 0x60, 0x80, 0xa0, 0xa1, 0xa2, 0xa3, 0xa4, 0xa5];
    if (id % 0x20 === 0) {
      if (id !== 0 && !mids.includes(id)) return ['NO DATA'];
      return [this.fmt([0x46, id, ...bitmaskFor(mids, id)])];
    }
    const w = (n: number) => [n >> 8, n & 0xff];
    const rec = (tid: number, uas: number, v: number, min: number, max: number) => [id, tid, uas, ...w(v), ...w(min), ...w(max)];
    let body: number[];
    if (id === 0x01) body = rec(0x01, 0x0a, 3690, 2870, 65535);
    else if (id === 0x21) body = rec(0x80, 0x01, 152, 0, 220);
    else if (id === 0xa1) body = rec(0x0b, 0x24, 4, 0, 65535);
    else if (id >= 0xa2 && id <= 0xa5) {
      const cyl1 = id === 0xa2;
      body = [...rec(0x0b, 0x24, cyl1 ? 12 : 0, 0, 65535), ...rec(0x0c, 0x24, cyl1 ? 3 : 0, 0, 65535)];
    } else return ['NO DATA'];
    return this.isoTp([0x46, ...body]);
  }

  /** Encode les valeurs physiques selon les formules inverses de SAE J1979. */
  private encode(pid: number, v: SimVehicle): number[] | null {
    const w = (x: number) => { const n = Math.max(0, Math.min(65535, Math.round(x))); return [n >> 8, n & 0xff]; };
    switch (pid) {
      case 0x01: return [0x00, 0x07, 0xe5, 0x00];
      case 0x03: return [v.coolant < 35 ? 0x01 : 0x02, 0x00];
      case 0x04: return [clampByte((v.load * 255) / 100)];
      case 0x05: return [clampByte(v.coolant + 40)];
      case 0x06: return [clampByte(128 + v.stft * 1.28)];
      case 0x07: return [clampByte(128 + 2.3 * 1.28)];
      case 0x0e: return [clampByte((v.advance + 64) * 2)];
      case 0x13: return [0x03];
      case 0x14: return [clampByte(v.o2 * 200), clampByte(128 + v.stft * 1.28)];
      case 0x15: return [clampByte((0.68 + Math.sin(v.rpm) * 0.02) * 200), 0xff];
      case 0x0b: return [clampByte(v.map)];
      case 0x0c: return w(v.rpm * 4);
      case 0x0d: return [clampByte(v.speed)];
      case 0x0f: return [clampByte(v.iat + 40)];
      case 0x10: return w(v.maf * 100);
      case 0x11: return [clampByte((v.throttle * 255) / 100)];
      case 0x1c: return [0x06];
      case 0x21: return [0x00, 0x00];
      case 0x2f: return [clampByte((v.fuel * 255) / 100)];
      case 0x42: return w(v.voltage * 1000);
      case 0x46: return [clampByte(v.ambient + 40)];
      default: return null;
    }
  }

  /** Émet la réponse après la latence, découpée en fragments ≤ 20 octets comme en BLE. */
  private async emitDelayed(out: string, latency: number): Promise<void> {
    await sleep(latency);
    if (this._state !== 'connected' || this.dropped) return;
    if (!this.opts.fragment) {
      this.emitChunk(out);
      return;
    }
    let i = 0;
    while (i < out.length) {
      const size = 1 + Math.floor(this.opts.rand() * 20);
      this.emitChunk(out.slice(i, i + size));
      i += size;
      if (i < out.length && this.opts.rand() < 0.3) await sleep(2);
    }
  }

  private emitChunk(chunk: string) {
    if (this._state !== 'connected' || this.dropped) return;
    debugLog.add('rx', visible(chunk));
    this.data.emit(chunk);
  }
}
