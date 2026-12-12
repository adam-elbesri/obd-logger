import type { DiagnosticId } from '../recorder/diagnostics';
import Dexie, { type Table } from 'dexie';

export interface SessionStats {
  durationMs: number;
  distanceKm: number;
  /** Vitesse moyenne sur la durée totale (arrêts compris). */
  avgSpeedKmh: number;
  maxSpeedKmh: number;
  maxRpm: number;
  /** Consommation moyenne estimée (L/100 km) si le MAF est disponible. */
  avgL100: number | null;
  /** Carburant consommé estimé (L). */
  fuelLitres?: number | null;
  /** Source de l'estimation : MAF mesuré ou speed-density (sans MAF). */
  fuelMethod?: 'maf' | 'speed-density' | null;
}

/** Une session = un trajet. */
export interface Session {
  id?: number;
  /** Début (ms epoch). */
  start: number;
  /** Fin, ou dernier échantillon écrit tant que la session est ouverte. */
  end: number;
  /** false tant que l'enregistrement est en cours (ou s'il a été interrompu brutalement). */
  closed: boolean;
  vin: string | null;
  protocol: string | null;
  supportedPids: number[];
  notes: string;
  sampleCount: number;
  /** Nombre de coupures du lien pendant la session. */
  dropouts: number;
  /** Modes diagnostic utilisés pendant la session. */
  diagnostics?: DiagnosticId[];
  stats?: SessionStats;
}

export interface Sample {
  id?: number;
  sessionId: number;
  /** Horodatage (ms epoch). */
  t: number;
  /** Numéro de PID mode 01 (ex. 0x0c). */
  pid: number;
  value: number;
}

export class ObdDatabase extends Dexie {
  sessions!: Table<Session, number>;
  samples!: Table<Sample, number>;

  constructor(name = 'obd-logger') {
    super(name);
    this.version(1).stores({
      sessions: '++id, start',
      // Index composé : lecture d'une session triée par temps, suppression par plage.
      samples: '++id, [sessionId+t]',
    });
  }

  /** Échantillons d'une session, triés par temps. */
  samplesOf(sessionId: number): Promise<Sample[]> {
    return this.samples
      .where('[sessionId+t]')
      .between([sessionId, Dexie.minKey], [sessionId, Dexie.maxKey])
      .toArray();
  }

  async deleteSession(sessionId: number): Promise<void> {
    await this.transaction('rw', this.sessions, this.samples, async () => {
      await this.samples
        .where('[sessionId+t]')
        .between([sessionId, Dexie.minKey], [sessionId, Dexie.maxKey])
        .delete();
      await this.sessions.delete(sessionId);
    });
  }
}

export const db = new ObdDatabase();
