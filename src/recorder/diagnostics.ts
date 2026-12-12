import { PID, PID_BY_NUM, type PidDef } from '../elm327/pids';
import {
  ElectricalAnalyzer,
  IdleHoldAnalyzer,
  O2ResponseAnalyzer,
  PushAnalyzer,
  WarmupAnalyzer,
  type GuidedAnalyzer,
  type GuidedReport,
} from './guidedTests';

/**
 * Modes diagnostic : on ne lit qu'un petit groupe de PIDs, le plus souvent possible,
 * pour observer un phénomène précis (sur K-line, ~1 lecture/s par PID au lieu de 10–20 s).
 */
export type DiagnosticId = 'exhaust' | 'intake' | 'warmup' | 'idleHold' | 'push' | 'o2Response' | 'electrical';

/** Repère à saisir pendant le test (boutons « off / on »), enregistré comme événement. */
export interface EventMarker {
  pid: number;
  off: string;
  on: string;
}

export interface DiagnosticPreset {
  id: DiagnosticId;
  name: string;
  /** Lus en boucle. */
  high: number[];
  /** Lus de temps en temps (contexte). */
  low: { pid: number; intervalMs: number }[];
  instructions: string[];
  /** Repère à saisir pendant le test. */
  marker?: EventMarker;
  /** Part maximale des requêtes pour les PIDs lents (défaut 0,15). */
  lowShare?: number;
}

export const DIAGNOSTICS: readonly DiagnosticPreset[] = [
  {
    id: 'exhaust',
    name: 'Échappement et sondes lambda',
    high: [PID.O2_S2, PID.O2_S1, PID.STFT, PID.RPM],
    low: [
      { pid: PID.COOLANT, intervalMs: 15000 },
      { pid: PID.SPEED, intervalMs: 5000 },
      { pid: PID.BATTERY, intervalMs: 10000 },
    ],
    instructions: [
      'Moteur chaud (liquide ≥ 75 °C), voiture à l’arrêt, frein à main serré.',
      'Ne touchez pas l’accélérateur pendant au moins 3 minutes.',
      'Le ralenti n’est compté qu’après 10 s sans montée en régime (après une décélération, le catalyseur est saturé d’oxygène et la sonde aval lit « pauvre » : normal).',
    ],
  },
  {
    id: 'intake',
    name: 'Admission (filtre à air)',
    high: [PID.RPM, PID.MAP, PID.THROTTLE],
    low: [
      { pid: PID.SPEED, intervalMs: 3000 },
      { pid: PID.IAT, intervalMs: 15000 },
    ],
    instructions: [
      'Contact mis moteur coupé quelques secondes au début : mesure de la pression atmosphérique.',
      'Moteur chaud, sur route dégagée et en sécurité, sans dépasser les limitations.',
      'En 2e, accélérez pied au plancher de 2 000 à ~5 000 tr/min. Répétez 2 ou 3 fois.',
      'Refaites le même test avec le filtre neuf pour comparer.',
    ],
  },
  {
    id: 'warmup',
    name: 'Test 2 — Passage en boucle fermée à froid',
    high: [PID.FUEL_SYS, PID.STFT, PID.O2_S1],
    low: [
      { pid: PID.COOLANT, intervalMs: 5000 },
      { pid: PID.RPM, intervalMs: 5000 },
    ],
    lowShare: 0.3,
    instructions: [
      'Moteur froid (après plusieurs heures d’arrêt). Contact mis, choisissez ce mode et démarrez l’enregistrement AVANT de lancer le moteur.',
      'Démarrez le moteur et laissez-le tourner au ralenti (ou roulez doucement) pendant 5 à 10 min.',
      'Signalez l’odeur avec la carte « Odeur d’essence » dès qu’elle apparaît.',
      'Lecture : moment du passage en boucle fermée (PID 03), correction juste après (+8 à +15 % = enrichissement), coïncidence avec l’odeur.',
    ],
  },
  {
    id: 'idleHold',
    name: 'Test 3 — Ralenti / 2 500 tr/min / ralenti',
    high: [PID.STFT, PID.O2_S1, PID.RPM],
    low: [
      { pid: PID.MAP, intervalMs: 3000 },
      { pid: PID.LTFT, intervalMs: 20000 },
      { pid: PID.COOLANT, intervalMs: 20000 },
    ],
    lowShare: 0.25,
    instructions: [
      'Moteur chaud (liquide ≥ 75 °C), à l’arrêt, frein à main serré, point mort.',
      '1 min au ralenti, sans toucher l’accélérateur.',
      '1 min à 2 500 tr/min tenus stables (entre 2 100 et 2 900).',
      'De nouveau 1 min au ralenti. Les 5 premières secondes de chaque palier ne comptent pas.',
    ],
  },
  {
    id: 'push',
    name: 'Test 4 — Pousser le moteur',
    high: [PID.O2_S1, PID.STFT],
    low: [{ pid: PID.RPM, intervalMs: 5000 }],
    marker: { pid: PID.PUSH, off: 'Relâché', on: 'Poussé' },
    instructions: [
      'Moteur chaud au ralenti, à l’arrêt, frein à main serré. Démarrez l’enregistrement.',
      'Un aide pousse le moteur vers l’arrière 20 s, puis relâche 20 s ; recommencez au moins 3 fois.',
      'Appuyez sur « Poussé » / « Relâché » à chaque changement (gardez les mains loin de la courroie et du ventilateur).',
      'Les 2 premières secondes après chaque changement ne comptent pas.',
    ],
  },
  {
    id: 'o2Response',
    name: 'Test 5 — Réactivité de la sonde amont',
    high: [PID.O2_S1, PID.RPM],
    low: [{ pid: PID.COOLANT, intervalMs: 20000 }],
    instructions: [
      'Moteur chaud, à l’arrêt, point mort. Démarrez l’enregistrement.',
      'Donnez 3 coups d’accélérateur francs (5 s entre chaque) : la sonde doit dépasser 0,8 V presque tout de suite.',
      'Montez à 3 000 tr/min puis lâchez d’un coup (3 fois) : la sonde doit tomber sous 0,1 V (coupure d’injection).',
    ],
  },
  {
    id: 'electrical',
    name: 'Test 6 — Charge électrique',
    high: [PID.BATTERY, PID.RPM],
    low: [],
    marker: { pid: PID.ELEC_LOAD, off: 'Consommateurs coupés', on: 'Phares + ventilation + dégivrage' },
    instructions: [
      'Démarrez l’enregistrement contact mis, moteur coupé (tension au repos), puis démarrez le moteur.',
      '30 s au ralenti sans consommateurs.',
      'Allumez phares, ventilation à fond et dégivrage arrière, appuyez sur le bouton correspondant, 30 s au ralenti.',
      '30 s à 2 000 tr/min. Repère : la tension doit dépasser 13,5 V moteur tournant.',
    ],
  },
];

export const DIAGNOSTIC_BY_ID = new Map(DIAGNOSTICS.map((d) => [d.id, d]));

/** Définitions de polling d'un mode diagnostic (priorités forcées). */
export function diagnosticDefs(preset: DiagnosticPreset): PidDef[] {
  const out: PidDef[] = [];
  for (const pid of preset.high) {
    const d = PID_BY_NUM.get(pid);
    if (d) out.push({ ...d, priority: 'high', intervalMs: 0, slowLink: undefined });
  }
  for (const { pid, intervalMs } of preset.low) {
    const d = PID_BY_NUM.get(pid);
    if (d) out.push({ ...d, priority: 'low', intervalMs, slowLink: undefined });
  }
  return out;
}

export type Verdict = 'insufficient' | 'normal' | 'unclear' | 'suspect';

interface Point { t: number; pid: number; value: number }

// --- Échappement --------------------------------------------------------------

export interface ExhaustReport {
  /** Durée cumulée de ralenti stable moteur chaud (ms). */
  stableIdleMs: number;
  /** Lectures de la sonde aval pendant ce ralenti stable. */
  downstreamReadings: number;
  /** Part de ces lectures « pauvres » (< 0,2 V), ou null. */
  downstreamLeanPct: number | null;
  downstreamMean: number | null;
  /** La sonde amont a-t-elle été vue riche ET pauvre (régulation active) ? */
  upstreamSwitching: boolean;
  stftMean: number | null;
  lastCoolant: number | null;
  verdict: Verdict;
  message: string;
}

export const IDLE_MIN_RPM = 450;
export const IDLE_MAX_RPM = 1100;
/** Délai après la dernière sortie du ralenti avant de considérer le ralenti stable. */
export const IDLE_SETTLE_MS = 10_000;
const WARM_COOLANT = 75;
const LEAN_V = 0.2;

/**
 * Analyse « ralenti stable » des sondes lambda. Hypothèse testée : une prise d'air
 * à l'échappement entre les deux sondes fait lire « pauvre » à la sonde aval au
 * ralenti (les pulsations des gaz aspirent de l'air par la fuite), alors que la
 * régulation (sonde amont, correction court terme) reste normale.
 */
export class ExhaustAnalyzer {
  private lastNonIdle = -Infinity;
  private lastRpmT: number | null = null;
  private lastRpmStable = false;
  private coolant: number | null = null;
  private stableIdleMs = 0;
  private down: number[] = [];
  private upLow = false;
  private upHigh = false;
  private stft: number[] = [];

  update(p: Point): void {
    switch (p.pid) {
      case PID.COOLANT:
        this.coolant = p.value;
        break;
      case PID.RPM: {
        const idle = p.value >= IDLE_MIN_RPM && p.value <= IDLE_MAX_RPM;
        // Historique inconnu au début : la stabilisation part de la première mesure.
        if (!idle || this.lastRpmT === null) this.lastNonIdle = p.t;
        const stable = this.isStable(p.t);
        if (stable && this.lastRpmStable && this.lastRpmT !== null && p.t - this.lastRpmT < 5000) {
          this.stableIdleMs += p.t - this.lastRpmT;
        }
        this.lastRpmT = p.t;
        this.lastRpmStable = stable;
        break;
      }
      case PID.O2_S2:
        if (this.isStable(p.t)) this.down.push(p.value);
        break;
      case PID.O2_S1:
        if (p.value < 0.3) this.upLow = true;
        if (p.value > 0.6) this.upHigh = true;
        break;
      case PID.STFT:
        if (this.isStable(p.t)) this.stft.push(p.value);
        break;
    }
  }

  private isStable(t: number): boolean {
    const warm = this.coolant === null || this.coolant >= WARM_COOLANT;
    return warm && this.lastRpmT !== null && t - this.lastNonIdle >= IDLE_SETTLE_MS && t - this.lastRpmT < 5000;
  }

  report(): ExhaustReport {
    const n = this.down.length;
    const leanPct = n ? (this.down.filter((v) => v < LEAN_V).length * 100) / n : null;
    const mean = n ? this.down.reduce((a, b) => a + b, 0) / n : null;
    const stftMean = this.stft.length ? this.stft.reduce((a, b) => a + b, 0) / this.stft.length : null;
    let verdict: Verdict;
    let message: string;
    if (this.coolant !== null && this.coolant < WARM_COOLANT) {
      verdict = 'insufficient';
      message = `Moteur pas assez chaud (${this.coolant} °C) : attendez au moins ${WARM_COOLANT} °C.`;
    } else if (this.stableIdleMs < 60_000 || n < 20) {
      verdict = 'insufficient';
      message = `Ralenti stable trop court (${Math.round(this.stableIdleMs / 1000)} s, ${n} lectures sonde aval) : visez 3 minutes sans toucher l’accélérateur.`;
    } else if (leanPct! >= 60) {
      verdict = 'suspect';
      message =
        'La sonde aval reste majoritairement « pauvre » au ralenti stable alors que la régulation est active : ' +
        'compatible avec une prise d’air à l’échappement entre les deux sondes (fuite autour du catalyseur), ' +
        'ou un défaut de la sonde aval. À faire contrôler sur pont.';
    } else if (leanPct! <= 20) {
      verdict = 'normal';
      message = 'Sonde aval stable côté « riche » au ralenti : pas de signe de prise d’air entre les deux sondes.';
    } else {
      verdict = 'unclear';
      message = 'Résultat intermédiaire : prolongez le ralenti stable ou refaites la mesure moteur bien chaud.';
    }
    if (verdict !== 'insufficient' && !(this.upLow && this.upHigh)) {
      message += ' Attention : la sonde amont n’a pas oscillé (régulation inactive ou sonde paresseuse).';
    }
    return {
      stableIdleMs: this.stableIdleMs,
      downstreamReadings: n,
      downstreamLeanPct: leanPct,
      downstreamMean: mean,
      upstreamSwitching: this.upLow && this.upHigh,
      stftMean,
      lastCoolant: this.coolant,
      verdict,
      message,
    };
  }
}

// --- Admission ----------------------------------------------------------------

export interface IntakeReport {
  /** Pression atmosphérique (MAP moteur coupé), ou null si jamais mesurée. */
  baroKpa: number | null;
  /** Pression d'admission max mesurée pied au plancher à haut régime. */
  maxMapHighLoad: number | null;
  /** Nombre de lectures pied au plancher à haut régime. */
  highLoadReadings: number;
  /** Écart atmosphère − MAP max (kPa). */
  deficitKpa: number | null;
  verdict: Verdict;
  message: string;
}

export const HIGH_RPM = 3500;
/** Papillon « absolu » : ~10–11 % fermé sur la 107, ~75–85 % pied au plancher. */
export const WOT_THROTTLE = 55;
const DEFAULT_BARO = 101.3;

/**
 * Restriction d'admission : pied au plancher à haut régime, la pression d'admission
 * doit approcher la pression atmosphérique. Un filtre colmaté crée une dépression
 * qui augmente avec le débit d'air. Repères indicatifs : ≤ 7 kPa d'écart normal,
 * > 12 kPa restriction nette.
 */
export class IntakeAnalyzer {
  private rpm: number | null = null;
  private throttle: number | null = null;
  private baro: number | null = null;
  private maxMap: number | null = null;
  private n = 0;

  update(p: Point): void {
    if (p.pid === PID.RPM) this.rpm = p.value;
    else if (p.pid === PID.THROTTLE) this.throttle = p.value;
    else if (p.pid === PID.MAP) {
      if (this.rpm !== null && this.rpm < 300 && p.value > 70) this.baro = Math.max(this.baro ?? 0, p.value);
      if (this.rpm !== null && this.rpm >= HIGH_RPM && this.throttle !== null && this.throttle >= WOT_THROTTLE) {
        this.maxMap = Math.max(this.maxMap ?? 0, p.value);
        this.n++;
      }
    }
  }

  report(): IntakeReport {
    const baro = this.baro ?? DEFAULT_BARO;
    const deficit = this.maxMap === null ? null : baro - this.maxMap;
    let verdict: Verdict;
    let message: string;
    const baroNote = this.baro === null ? ` (pression atmosphérique non mesurée, ${DEFAULT_BARO} kPa supposés)` : '';
    if (deficit === null || this.n < 2) {
      verdict = 'insufficient';
      message = `Pas assez de mesures pied au plancher au-dessus de ${HIGH_RPM} tr/min (${this.n}).`;
    } else if (deficit <= 7) {
      verdict = 'normal';
      message = `Écart de ${deficit.toFixed(0)} kPa à haut régime : pas de restriction notable${baroNote}.`;
    } else if (deficit <= 12) {
      verdict = 'unclear';
      message = `Écart de ${deficit.toFixed(0)} kPa : légère restriction possible${baroNote}. Comparez avec le filtre neuf.`;
    } else {
      verdict = 'suspect';
      message = `Écart de ${deficit.toFixed(0)} kPa à haut régime : restriction d’admission nette (filtre colmaté ?)${baroNote}.`;
    }
    return { baroKpa: this.baro, maxMapHighLoad: this.maxMap, highLoadReadings: this.n, deficitKpa: deficit, verdict, message };
  }
}

export type GuidedId = Exclude<DiagnosticId, 'exhaust' | 'intake'>;

export const isGuided = (id: DiagnosticId): id is GuidedId => id !== 'exhaust' && id !== 'intake';

export function createGuidedAnalyzer(id: GuidedId): GuidedAnalyzer {
  switch (id) {
    case 'warmup': return new WarmupAnalyzer();
    case 'idleHold': return new IdleHoldAnalyzer();
    case 'push': return new PushAnalyzer();
    case 'o2Response': return new O2ResponseAnalyzer();
    case 'electrical': return new ElectricalAnalyzer();
  }
}

export interface SamplesAnalysis {
  exhaust: ExhaustReport | null;
  intake: IntakeReport | null;
  guided: Partial<Record<GuidedId, GuidedReport>>;
}

/**
 * Analyse a posteriori d'un trajet (échantillons triés par t). Les tests guidés ne
 * sont analysés que s'ils figurent dans `guided` (modes utilisés pendant le trajet).
 */
export function analyzeSamples(samples: readonly Point[], guided: readonly GuidedId[] = []): SamplesAnalysis {
  const pids = new Set(samples.map((s) => s.pid));
  const ex = pids.has(PID.O2_S2) && pids.has(PID.RPM) ? new ExhaustAnalyzer() : null;
  const inn = pids.has(PID.MAP) && pids.has(PID.RPM) && pids.has(PID.THROTTLE) ? new IntakeAnalyzer() : null;
  const g = guided.map((id) => [id, createGuidedAnalyzer(id)] as const);
  for (const s of samples) {
    ex?.update(s);
    inn?.update(s);
    for (const [, a] of g) a.update(s);
  }
  return {
    exhaust: ex?.report() ?? null,
    intake: inn?.report() ?? null,
    guided: Object.fromEntries(g.map(([id, a]) => [id, a.report()])),
  };
}
