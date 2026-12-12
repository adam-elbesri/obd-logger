import { PID } from '../elm327/pids';

/**
 * Localisation d'une odeur d'essence : l'utilisateur signale l'odeur (0 aucune,
 * 1 légère, 2 forte) et l'état du recyclage d'air pendant l'enregistrement ; on
 * mesure ensuite la part du temps avec odeur selon les conditions (moteur froid/chaud,
 * arrêt/roulage, recyclage). Le contraste entre conditions oriente vers la source.
 */

interface Point { t: number; pid: number; value: number }

export type Bucket =
  | 'cold' | 'warm'
  | 'stopped' | 'moving' | 'engineOff'
  | 'recircOn' | 'recircOff';

export const BUCKET_LABEL: Record<Bucket, string> = {
  cold: 'Moteur froid (< 60 °C)',
  warm: 'Moteur chaud (≥ 60 °C)',
  stopped: 'À l’arrêt, moteur tournant',
  moving: 'En roulant',
  engineOff: 'Moteur coupé',
  recircOn: 'Recyclage d’air activé',
  recircOff: 'Recyclage d’air désactivé (air extérieur)',
};

export interface BucketStat {
  bucket: Bucket;
  exposureMs: number;
  odorMs: number;
  strongMs: number;
  /** Part du temps avec odeur, ou null si exposition < 60 s. */
  odorPct: number | null;
}

export interface OdorEvent {
  t: number;
  level: number;
  coolant: number | null;
  rpm: number | null;
  speed: number | null;
  recirc: boolean | null;
}

export interface OdorReport {
  events: OdorEvent[];
  buckets: BucketStat[];
  hints: string[];
}

const MIN_EXPOSURE_MS = 60_000;
const MAX_STEP_MS = 6_000;
const COLD_C = 60;

export function analyzeOdor(samples: readonly Point[]): OdorReport | null {
  if (!samples.some((s) => s.pid === PID.ODOR)) return null;
  const clockPid = samples.some((s) => s.pid === PID.SPEED) ? PID.SPEED : PID.RPM;

  let odor = 0;
  let recirc: boolean | null = null;
  let coolant: number | null = null;
  let rpm: number | null = null;
  let speed: number | null = null;
  let prevT: number | null = null;
  const events: OdorEvent[] = [];
  const acc = new Map<Bucket, { e: number; o: number; s: number }>();
  const add = (b: Bucket, dt: number) => {
    const a = acc.get(b) ?? { e: 0, o: 0, s: 0 };
    a.e += dt;
    if (odor > 0) a.o += dt;
    if (odor > 1) a.s += dt;
    acc.set(b, a);
  };

  for (const p of samples) {
    switch (p.pid) {
      case PID.ODOR:
        odor = p.value;
        events.push({ t: p.t, level: p.value, coolant, rpm, speed, recirc });
        break;
      case PID.RECIRC: recirc = p.value > 0; break;
      case PID.COOLANT: coolant = p.value; break;
      case PID.RPM: rpm = p.value; break;
      case PID.SPEED: speed = p.value; break;
    }
    if (p.pid !== clockPid) continue;
    if (prevT !== null) {
      const dt = Math.min(MAX_STEP_MS, p.t - prevT);
      if (dt > 0) {
        if (coolant !== null) add(coolant < COLD_C ? 'cold' : 'warm', dt);
        if (rpm !== null && rpm < 300) add('engineOff', dt);
        else if (speed !== null) add(speed > 0 ? 'moving' : 'stopped', dt);
        if (recirc !== null) add(recirc ? 'recircOn' : 'recircOff', dt);
      }
    }
    prevT = p.t;
  }

  const order: Bucket[] = ['cold', 'warm', 'stopped', 'moving', 'engineOff', 'recircOn', 'recircOff'];
  const buckets: BucketStat[] = order
    .filter((b) => acc.has(b))
    .map((b) => {
      const a = acc.get(b)!;
      return { bucket: b, exposureMs: a.e, odorMs: a.o, strongMs: a.s, odorPct: a.e >= MIN_EXPOSURE_MS ? (a.o * 100) / a.e : null };
    });
  const pct = (b: Bucket) => buckets.find((x) => x.bucket === b)?.odorPct ?? null;
  return { events, buckets, hints: hints(pct) };
}

/** Pistes d'interprétation quand deux conditions opposées ont été suffisamment observées. */
function hints(pct: (b: Bucket) => number | null): string[] {
  const out: string[] = [];
  const cmp = (a: Bucket, b: Bucket, ifA: string, ifB: string, same: string) => {
    const pa = pct(a);
    const pb = pct(b);
    if (pa === null || pb === null) return;
    if (pa - pb >= 30) out.push(ifA);
    else if (pb - pa >= 30) out.push(ifB);
    else out.push(same);
  };
  cmp('recircOff', 'recircOn',
    'L’odeur diminue nettement avec le recyclage d’air : elle entre par la prise d’air extérieur (bas du pare-brise) → source dans le compartiment moteur ou à l’échappement.',
    'L’odeur est plus présente avec le recyclage : source probablement DANS l’habitacle ou dessous (trappe de pompe à essence sous la banquette arrière, réservoir, joints de caisse).',
    'Le recyclage change peu l’odeur : source proche de l’habitacle (pompe/réservoir sous la banquette, fuite sous le plancher) plutôt que la prise d’air.');
  cmp('cold', 'warm',
    'Odeur surtout moteur froid : typique des gaz d’échappement (mélange enrichi à froid) qui entrent dans l’habitacle → fuite d’échappement ou passage par la caisse.',
    'Odeur surtout moteur chaud : vapeurs d’essence chauffées (fuite au niveau du moteur ou d’une conduite près de l’échappement, canister).',
    'Pas de différence froid/chaud marquée.');
  cmp('stopped', 'moving',
    'Odeur surtout à l’arrêt : les fumées stagnent sous la voiture et entrent dans l’habitacle → échappement (fuite ou sortie) ou compartiment moteur.',
    'Odeur surtout en roulant : dépression dans l’habitacle qui aspire par un joint ou un trou de caisse, ou essence qui bouge dans le réservoir (pompe, jauge, goulotte).',
    'Pas de différence arrêt/roulage marquée.');
  if ((pct('engineOff') ?? 0) >= 30) {
    out.push('Odeur présente moteur coupé : ce ne sont pas des gaz d’échappement → essence liquide ou vapeurs (réservoir, pompe, conduites, canister). Vérifiez les traces sous la voiture.');
  }
  return out;
}
