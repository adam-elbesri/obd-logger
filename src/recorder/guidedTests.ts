import { FUEL_SYS_LABEL, PID, isClosedLoop } from '../elm327/pids';
import type { MonitorReport } from '../elm327/dtc';
import type { Verdict } from './diagnostics';

/**
 * Tests guidés pour départager les hypothèses d'une odeur d'essence / mélange riche :
 * fuite au collecteur, raté d'allumage, alimentation, alternateur.
 * Chaque analyseur consomme les échantillons dans l'ordre et produit un verdict,
 * un message et des lignes de détail (affichées en direct et dans le détail du trajet).
 */

interface Point { t: number; pid: number; value: number }

export interface GuidedReport {
  verdict: Verdict;
  message: string;
  details: string[];
}

export interface GuidedAnalyzer {
  update(p: Point): void;
  report(): GuidedReport;
}

const fr = (n: number, d = 1) => n.toFixed(d).replace('.', ',');
const mean = (xs: readonly number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const fmtOpt = (n: number | null, d: number, unit: string) => (n === null ? '—' : `${fr(n, d)} ${unit}`.trim());
const secs = (ms: number) => `${Math.round(ms / 1000)} s`;

export const IDLE_MIN = 450;
export const IDLE_MAX = 1100;

// --- Test 2 : passage en boucle fermée à froid ---------------------------------

/** Correction court terme moyenne au-delà de laquelle on parle d'enrichissement. */
const RICH_TRIM = 8;
/** Fenêtre d'observation après le passage en boucle fermée. */
const AFTER_CL_MS = 90_000;
/** Écart maximal entre passage en boucle fermée et odeur pour parler de coïncidence. */
const COINCIDENCE_MS = 60_000;

export class WarmupAnalyzer implements GuidedAnalyzer {
  private start: number | null = null;
  private coolant: number | null = null;
  private firstStatus: number | null = null;
  private sawOpenLoop = false;
  private clT: number | null = null;
  private clCoolant: number | null = null;
  private stftBefore: number[] = [];
  private stftAfter: number[] = [];
  private stftLater: number[] = [];
  private odorT: number | null = null;
  private startCoolant: number | null = null;

  update(p: Point): void {
    this.start ??= p.t;
    switch (p.pid) {
      case PID.COOLANT:
        this.coolant = p.value;
        this.startCoolant ??= p.value;
        break;
      case PID.FUEL_SYS:
        this.firstStatus ??= p.value;
        if (p.value & 0x01) this.sawOpenLoop = true;
        if (this.clT === null && this.sawOpenLoop && isClosedLoop(p.value)) {
          this.clT = p.t;
          this.clCoolant = this.coolant;
        }
        break;
      case PID.STFT:
        if (this.clT === null) this.stftBefore.push(p.value);
        else if (p.t - this.clT <= AFTER_CL_MS) this.stftAfter.push(p.value);
        else this.stftLater.push(p.value);
        break;
      case PID.ODOR:
        if (p.value > 0 && this.odorT === null) this.odorT = p.t;
        break;
    }
  }

  report(): GuidedReport {
    const rel = (t: number | null) => (t === null || this.start === null ? '—' : `à ${secs(t - this.start)}`);
    const after = mean(this.stftAfter);
    const later = mean(this.stftLater);
    const peak = this.stftAfter.length ? Math.max(...this.stftAfter) : null;
    const details = [
      `Liquide au début : ${fmtOpt(this.startCoolant, 0, '°C')} · maintenant : ${fmtOpt(this.coolant, 0, '°C')}`,
      `Système carburant au début : ${this.firstStatus === null ? '—' : FUEL_SYS_LABEL[this.firstStatus] ?? this.firstStatus}`,
      `Passage en boucle fermée : ${rel(this.clT)}${this.clCoolant !== null ? ` (liquide ${this.clCoolant} °C)` : ''}`,
      `Correction court terme 90 s après : moyenne ${fmtOpt(after, 1, '%')}, pic ${fmtOpt(peak, 1, '%')} (${this.stftAfter.length} lectures)`,
      `Correction court terme ensuite : ${fmtOpt(later, 1, '%')}`,
      `Première odeur signalée : ${rel(this.odorT)}`,
    ];
    let verdict: Verdict;
    let message: string;
    if (this.firstStatus !== null && !this.sawOpenLoop) {
      verdict = 'insufficient';
      message = 'Le calculateur est déjà en boucle fermée : refaites le test moteur froid (après une nuit), en démarrant l’enregistrement avant le moteur.';
    } else if (this.clT === null) {
      verdict = 'insufficient';
      message = this.sawOpenLoop ? 'Toujours en boucle ouverte (moteur froid) : laissez tourner jusqu’au passage en boucle fermée.' : 'Pas encore de lecture du système carburant (PID 03).';
    } else if (this.stftAfter.length < 10) {
      verdict = 'insufficient';
      message = 'Boucle fermée atteinte : continuez au moins 1 min 30 pour mesurer la correction.';
    } else {
      const rich = after! >= RICH_TRIM || (peak! >= RICH_TRIM + 4 && after! >= RICH_TRIM - 3);
      const gap = this.odorT === null ? null : this.odorT - this.clT;
      const coincide = gap !== null && Math.abs(gap) <= COINCIDENCE_MS;
      if (rich && coincide) {
        verdict = 'suspect';
        message = `La correction monte à ${fr(after!)} % juste après le passage en boucle fermée et l’odeur apparaît ${secs(Math.abs(gap!))} ${gap! >= 0 ? 'après' : 'avant'} : c’est bien l’enrichissement décidé par le calculateur qui cause l’odeur (il compense un mélange vu « pauvre » : fuite ou sonde trompée).`;
      } else if (rich) {
        verdict = 'suspect';
        message = `La correction monte à ${fr(after!)} % après le passage en boucle fermée : le calculateur enrichit (fuite ou sonde trompée).` +
          (gap === null ? ' Signalez l’odeur avec les boutons pour vérifier la coïncidence.' : ` Mais l’odeur est apparue ${secs(Math.abs(gap))} ${gap >= 0 ? 'après' : 'avant'} : pas de coïncidence nette.`);
      } else if (after! < 5) {
        verdict = 'normal';
        message = `Correction modérée (${fr(after!)} %) après le passage en boucle fermée : pas d’enrichissement anormal à froid.` +
          (coincide ? ' L’odeur coïncide quand même avec ce passage : regardez plutôt du côté de la boucle ouverte (enrichissement à froid normal) et des fuites d’échappement.' : '');
      } else {
        verdict = 'unclear';
        message = `Correction intermédiaire (${fr(after!)} %) après le passage en boucle fermée.`;
      }
    }
    return { verdict, message, details };
  }
}

// --- Test 3 : ralenti / 2 500 tr/min / ralenti --------------------------------

export const HOLD_MIN = 2100;
export const HOLD_MAX = 2900;
/** Délai après un changement de régime avant de compter les mesures. */
const PHASE_SETTLE_MS = 5000;
const MIN_PHASE_READINGS = 15;
const LEAN_V = 0.2;

type Phase = 'idle' | 'hold' | 'other';

interface PhaseAcc { ms: number; stft: number[]; o2: number[]; map: number[] }

export class IdleHoldAnalyzer implements GuidedAnalyzer {
  private phase: Phase = 'other';
  private phaseStart = 0;
  private lastRpmT: number | null = null;
  private coolant: number | null = null;
  private ltft: number | null = null;
  private readonly acc: Record<'idle' | 'hold', PhaseAcc> = {
    idle: { ms: 0, stft: [], o2: [], map: [] },
    hold: { ms: 0, stft: [], o2: [], map: [] },
  };

  private settled(t: number): 'idle' | 'hold' | null {
    if (this.phase === 'other' || this.lastRpmT === null || t - this.lastRpmT > 5000) return null;
    return t - this.phaseStart >= PHASE_SETTLE_MS ? this.phase : null;
  }

  update(p: Point): void {
    switch (p.pid) {
      case PID.COOLANT: this.coolant = p.value; return;
      case PID.LTFT: this.ltft = p.value; return;
      case PID.RPM: {
        const ph: Phase = p.value >= IDLE_MIN && p.value <= IDLE_MAX ? 'idle' : p.value >= HOLD_MIN && p.value <= HOLD_MAX ? 'hold' : 'other';
        const prev = this.settled(p.t);
        if (prev && this.lastRpmT !== null && ph === this.phase) this.acc[prev].ms += p.t - this.lastRpmT;
        if (ph !== this.phase || this.lastRpmT === null) {
          this.phase = ph;
          this.phaseStart = p.t;
        }
        this.lastRpmT = p.t;
        return;
      }
    }
    const ph = this.settled(p.t);
    if (!ph) return;
    if (p.pid === PID.STFT) this.acc[ph].stft.push(p.value);
    else if (p.pid === PID.O2_S1) this.acc[ph].o2.push(p.value);
    else if (p.pid === PID.MAP) this.acc[ph].map.push(p.value);
  }

  report(): GuidedReport {
    const s = (ph: 'idle' | 'hold') => {
      const a = this.acc[ph];
      return {
        ms: a.ms,
        n: a.stft.length,
        stft: mean(a.stft),
        lean: a.o2.length ? (a.o2.filter((v) => v < LEAN_V).length * 100) / a.o2.length : null,
        o2max: a.o2.length ? Math.max(...a.o2) : null,
        map: mean(a.map),
      };
    };
    const idle = s('idle');
    const hold = s('hold');
    const line = (label: string, x: ReturnType<typeof s>) =>
      `${label} : ${secs(x.ms)} stables · correction ${fmtOpt(x.stft, 1, '%')} (${x.n} lectures) · sonde amont ${x.lean === null ? '—' : fr(x.lean, 0) + ' % « pauvre »'}, max ${fmtOpt(x.o2max, 2, 'V')} · admission ${fmtOpt(x.map, 0, 'kPa')}`;
    const details = [
      line('Ralenti', idle),
      line('2 500 tr/min', hold),
      `Correction long terme (dernière) : ${fmtOpt(this.ltft, 1, '%')} · liquide ${fmtOpt(this.coolant, 0, '°C')}`,
    ];
    let verdict: Verdict;
    let message: string;
    if (this.coolant !== null && this.coolant < 75) {
      verdict = 'insufficient';
      message = `Moteur pas assez chaud (${this.coolant} °C) : attendez au moins 75 °C.`;
    } else if (idle.n < MIN_PHASE_READINGS || hold.n < MIN_PHASE_READINGS) {
      verdict = 'insufficient';
      message = `Pas encore assez de mesures stables (ralenti ${idle.n}, 2 500 tr/min ${hold.n} ; il en faut ${MIN_PHASE_READINGS} de chaque, soit ~1 min par palier, régime entre ${HOLD_MIN} et ${HOLD_MAX} tr/min).`;
    } else {
      const it = idle.stft!;
      const ht = hold.stft!;
      const mapNote = idle.map !== null && idle.map > 40
        ? ` Pression d’admission au ralenti élevée (${fr(idle.map, 0)} kPa) : une prise d’air à l’admission est aussi possible.`
        : ' Pression d’admission au ralenti normale : plutôt une fuite d’échappement (avant la sonde amont).';
      if (it >= RICH_TRIM && ht <= it - 5 && ht < RICH_TRIM) {
        verdict = 'suspect';
        message = `Correction haute au ralenti (${fr(it)} %) qui redescend à ${HOLD_MIN}–${HOLD_MAX} tr/min (${fr(ht)} %) : signature d’une fuite, qui pèse surtout quand le débit de gaz est faible.` + mapNote;
      } else if (it >= RICH_TRIM && ht >= RICH_TRIM - 2) {
        verdict = 'suspect';
        message = `Correction haute partout (ralenti ${fr(it)} %, 2 500 tr/min ${fr(ht)} %) : plutôt un manque d’essence (pompe, filtre, injecteur), moins probable.`;
      } else if (Math.abs(it) < 5 && Math.abs(ht) < 5) {
        if (idle.lean !== null && idle.lean >= 70) {
          verdict = 'unclear';
          message = `Corrections normales mais sonde amont très souvent « pauvre » au ralenti (${fr(idle.lean, 0)} %) : compatible avec un raté d’allumage (oxygène non brûlé). À ~1 lecture/s, les pics brefs ne sont pas tous visibles : confirmez par le test 1 (moniteur de ratés).`;
        } else {
          verdict = 'normal';
          message = 'Corrections normales au ralenti comme à 2 500 tr/min : pas de fuite ni de manque d’essence visibles.';
        }
      } else {
        verdict = 'unclear';
        message = `Corrections intermédiaires (ralenti ${fr(it)} %, 2 500 tr/min ${fr(ht)} %) : refaites le test, paliers plus longs.`;
      }
    }
    return { verdict, message, details };
  }
}

// --- Test 4 : pousser le moteur ----------------------------------------------

/** Délai après un changement (poussé ↔ relâché) avant de compter les mesures. */
const PUSH_SETTLE_MS = 2000;

interface Segment { pushed: boolean; stft: number[]; o2: number[] }

export class PushAnalyzer implements GuidedAnalyzer {
  private pushed: boolean | null = null;
  private changeT = 0;
  private segments: Segment[] = [];

  update(p: Point): void {
    if (p.pid === PID.PUSH) {
      const v = p.value > 0;
      if (v === this.pushed) return;
      this.pushed = v;
      this.changeT = p.t;
      this.segments.push({ pushed: v, stft: [], o2: [] });
      return;
    }
    const seg = this.segments[this.segments.length - 1];
    if (!seg || p.t - this.changeT < PUSH_SETTLE_MS) return;
    if (p.pid === PID.STFT) seg.stft.push(p.value);
    else if (p.pid === PID.O2_S1) seg.o2.push(p.value);
  }

  report(): GuidedReport {
    const all = (pushed: boolean, k: 'stft' | 'o2') => this.segments.filter((s) => s.pushed === pushed).flatMap((s) => s[k]);
    const leanPct = (xs: number[]) => (xs.length ? (xs.filter((v) => v < LEAN_V).length * 100) / xs.length : null);
    const sP = mean(all(true, 'stft'));
    const sR = mean(all(false, 'stft'));
    const lP = leanPct(all(true, 'o2'));
    const lR = leanPct(all(false, 'o2'));
    const cycles = this.segments.filter((s) => s.pushed).length;

    // Cohérence cycle par cycle : chaque poussée comparée aux relâchés qui l'encadrent.
    let consistent = 0;
    let compared = 0;
    const dStft = sP !== null && sR !== null ? sP - sR : null;
    this.segments.forEach((seg, i) => {
      if (!seg.pushed) return;
      const around = [this.segments[i - 1], this.segments[i + 1]].filter((x) => x && !x.pushed).flatMap((x) => x.stft);
      const a = mean(seg.stft);
      const b = mean(around);
      if (a === null || b === null || dStft === null) return;
      compared++;
      if (Math.sign(a - b) === Math.sign(dStft) && Math.abs(a - b) >= 1.5) consistent++;
    });

    const details = [
      `Cycles « poussé » : ${cycles}`,
      `Correction court terme : poussé ${fmtOpt(sP, 1, '%')} · relâché ${fmtOpt(sR, 1, '%')} · écart ${fmtOpt(dStft, 1, 'pts')}`,
      `Sonde amont « pauvre » (< 0,2 V) : poussé ${fmtOpt(lP, 0, '%')} · relâché ${fmtOpt(lR, 0, '%')}`,
      `Cycles où la correction bouge dans le même sens : ${compared ? `${consistent}/${compared}` : '—'}`,
    ];
    let verdict: Verdict;
    let message: string;
    const nP = all(true, 'stft').length;
    const nR = all(false, 'stft').length;
    if (cycles < 2 || nP < 8 || nR < 8) {
      verdict = 'insufficient';
      message = `Pas encore assez de mesures (${cycles} poussée(s), ${nP} lectures poussé, ${nR} relâché) : faites au moins 3 cycles de 20 s poussé / 20 s relâché, en appuyant sur les boutons à chaque changement.`;
    } else {
      const dLean = lP !== null && lR !== null ? lP - lR : 0;
      const follows = (Math.abs(dStft!) >= 3 && consistent >= Math.ceil(compared * 0.67)) || Math.abs(dLean) >= 25;
      if (follows) {
        verdict = 'suspect';
        message = `Les valeurs suivent le rythme des poussées (correction ${dStft! >= 0 ? '+' : ''}${fr(dStft!)} pts, sonde « pauvre » ${dLean >= 0 ? '+' : ''}${fr(dLean, 0)} pts quand le moteur est poussé) : une fuite qui s’ouvre et se ferme avec le mouvement du moteur (collecteur, bride, flexible) est quasiment confirmée.`;
      } else if (Math.abs(dStft!) < 1.5 && Math.abs(dLean) < 10) {
        verdict = 'normal';
        message = 'Aucune réaction aux poussées : pas de fuite qui dépend de la position du moteur (une fuite permanente reste possible, voir test 3).';
      } else {
        verdict = 'unclear';
        message = 'Réaction faible ou irrégulière : refaites quelques cycles en poussant toujours de la même façon.';
      }
    }
    return { verdict, message, details };
  }
}

// --- Test 5 : réactivité de la sonde amont -----------------------------------

const RICH_V = 0.8;
const CUT_V = 0.1;
const RESPONSE_MS = 3000;

export class O2ResponseAnalyzer implements GuidedAnalyzer {
  private rpm: Point[] = [];
  private o2: Point[] = [];

  update(p: Point): void {
    if (p.pid === PID.RPM) this.rpm.push(p);
    else if (p.pid === PID.O2_S1) this.o2.push(p);
  }

  /** Coups d'accélérateur (montée franche du régime) et décélérations depuis ≥ 2 500 tr/min. */
  private events(): { blips: number[]; decels: number[] } {
    const blips: number[] = [];
    const decels: number[] = [];
    let lastBlip = -Infinity;
    let lastDecel = -Infinity;
    for (let i = 1; i < this.rpm.length; i++) {
      const a = this.rpm[i - 1];
      const b = this.rpm[i];
      if (b.t - a.t > 3000) continue;
      if (b.value - a.value >= 500 && b.t - lastBlip > 4000) {
        blips.push(a.t);
        lastBlip = b.t;
      }
      if (a.value >= 2500 && a.value - b.value >= 300 && a.t - lastDecel > 4000) {
        decels.push(a.t);
        lastDecel = a.t;
      }
    }
    return { blips, decels };
  }

  private window(t0: number): number[] {
    return this.o2.filter((p) => p.t >= t0 - 500 && p.t <= t0 + RESPONSE_MS).map((p) => p.value);
  }

  report(): GuidedReport {
    const { blips, decels } = this.events();
    const richOk = blips.filter((t) => this.window(t).some((v) => v >= RICH_V)).length;
    const cutOk = decels.filter((t) => this.window(t).some((v) => v <= CUT_V)).length;
    const max = this.o2.length ? Math.max(...this.o2.map((p) => p.value)) : null;
    const min = this.o2.length ? Math.min(...this.o2.map((p) => p.value)) : null;
    const details = [
      `Coups d’accélérateur détectés : ${blips.length}, dont ${richOk} avec la sonde > ${fr(RICH_V, 1)} V en moins de ${secs(RESPONSE_MS)}`,
      `Lâchers depuis ≥ 2 500 tr/min : ${decels.length}, dont ${cutOk} avec la sonde < ${fr(CUT_V, 1)} V`,
      `Sonde amont sur tout le test : min ${fmtOpt(min, 2, 'V')}, max ${fmtOpt(max, 2, 'V')} (${this.o2.length} lectures)`,
    ];
    let verdict: Verdict;
    let message: string;
    if (blips.length < 2 && decels.length < 2) {
      verdict = 'insufficient';
      message = 'Donnez au moins 3 coups d’accélérateur francs, puis montez à 3 000 tr/min et lâchez d’un coup (3 fois), en laissant 5 s entre chaque.';
    } else {
      const richRatio = blips.length ? richOk / blips.length : null;
      const cutRatio = decels.length ? cutOk / decels.length : null;
      if (richRatio !== null && richRatio < 0.5 && (max ?? 0) < RICH_V) {
        verdict = 'suspect';
        message = `La sonde ne monte jamais franchement (max ${fr(max ?? 0, 2)} V), même sur les coups d’accélérateur : elle est trompée par de l’air extérieur (fuite avant la sonde) ou fatiguée.`;
      } else if ((richRatio ?? 1) < 0.5 || (cutRatio ?? 1) < 0.5) {
        verdict = 'unclear';
        message = 'Réponse incomplète : la sonde ne réagit pas à chaque fois. À ~2 lectures/s, une réponse très brève peut être manquée : refaites le test en tenant chaque coup d’accélérateur 1 s.';
      } else {
        verdict = 'normal';
        message = 'La sonde réagit franchement dans les deux sens (riche à l’accélération, pauvre en coupure) : elle n’est ni paresseuse ni noyée d’air extérieur.';
      }
    }
    return { verdict, message, details };
  }
}

// --- Test 6 : charge électrique ----------------------------------------------

const CHARGE_MIN_V = 13.5;
const CHARGE_GOOD_V = 13.8;

type ElecBucket = 'off' | 'idle' | 'idleLoad' | 'high';

export class ElectricalAnalyzer implements GuidedAnalyzer {
  private rpm: number | null = null;
  private rpmT = -Infinity;
  private load = false;
  private readonly v: Record<ElecBucket, number[]> = { off: [], idle: [], idleLoad: [], high: [] };

  update(p: Point): void {
    if (p.pid === PID.RPM) {
      this.rpm = p.value;
      this.rpmT = p.t;
    } else if (p.pid === PID.ELEC_LOAD) {
      this.load = p.value > 0;
    } else if (p.pid === PID.BATTERY && this.rpm !== null && p.t - this.rpmT < 3000) {
      const r = this.rpm;
      if (r < 300) this.v.off.push(p.value);
      else if (r >= IDLE_MIN && r <= IDLE_MAX) this.v[this.load ? 'idleLoad' : 'idle'].push(p.value);
      else if (r >= 1800) this.v.high.push(p.value);
    }
  }

  report(): GuidedReport {
    const st = (b: ElecBucket) => ({ n: this.v[b].length, mean: mean(this.v[b]), max: this.v[b].length ? Math.max(...this.v[b]) : null, min: this.v[b].length ? Math.min(...this.v[b]) : null });
    const off = st('off');
    const idle = st('idle');
    const load = st('idleLoad');
    const high = st('high');
    const row = (label: string, x: ReturnType<typeof st>) => `${label} : ${x.n ? `moy. ${fr(x.mean!, 2)} V, min ${fr(x.min!, 2)}, max ${fr(x.max!, 2)} (${x.n})` : '—'}`;
    const details = [
      row('Moteur coupé, contact mis', off),
      row('Ralenti sans consommateurs', idle),
      row('Ralenti avec phares + ventilation + dégivrage', load),
      row('≥ 1 800 tr/min', high),
      'Tension lue par le dongle sur la prise OBD : souvent 0,1 à 0,3 V sous la tension aux bornes de la batterie.',
    ];
    const running = [...this.v.idle, ...this.v.idleLoad, ...this.v.high];
    const maxRun = running.length ? Math.max(...running) : null;
    let verdict: Verdict;
    let message: string;
    if (idle.n < 3 || high.n < 3) {
      verdict = 'insufficient';
      message = `Mesurez au moins 15 s dans chaque situation : ralenti sans consommateurs (${idle.n}), ralenti avec consommateurs (${load.n}), 2 000 tr/min (${high.n}).`;
    } else if (maxRun! < CHARGE_MIN_V) {
      verdict = 'suspect';
      message = `La tension ne dépasse jamais ${fr(CHARGE_MIN_V)} V moteur tournant (max ${fr(maxRun!, 2)} V) : alternateur, régulateur ou courroie à contrôler.`;
    } else if (load.n >= 3 && load.mean! < 13.0) {
      verdict = 'suspect';
      message = `La tension chute à ${fr(load.mean!, 2)} V avec les consommateurs au ralenti : l’alternateur ne suit pas (courroie qui patine, alternateur faible).`;
    } else if (maxRun! >= CHARGE_GOOD_V && (load.n < 3 || load.mean! >= 13.2)) {
      verdict = 'normal';
      message = `Charge correcte (jusqu’à ${fr(maxRun!, 2)} V)${load.n < 3 ? ' ; testez aussi avec les consommateurs allumés' : ', y compris sous charge'}.`;
    } else {
      verdict = 'unclear';
      message = `Charge limite (max ${fr(maxRun!, 2)} V) : à recontrôler au multimètre aux bornes de la batterie.`;
    }
    return { verdict, message, details };
  }
}

// --- Test 1 : moniteur de ratés (0101 + codes en attente) ----------------------

/**
 * Verdict sur la piste « raté d'allumage » à partir des moniteurs et des codes
 * mémorisés/en attente. Les codes P0300–P0304 signalent des ratés.
 */
export function misfireMonitorVerdict(
  r: MonitorReport,
  pending: readonly string[] | null,
  stored: readonly string[] | null,
): { verdict: Verdict; message: string } {
  const codes = [...(pending ?? []), ...(stored ?? [])];
  const misfireCodes = codes.filter((c) => /^P030\d$/.test(c));
  const m = r.monitors.find((x) => x.name === 'Ratés d’allumage');
  if (misfireCodes.length) {
    return { verdict: 'suspect', message: `Code(s) de ratés présent(s) : ${[...new Set(misfireCodes)].join(', ')}. La piste du raté d’allumage est confirmée (bougie, bobine, injecteur du cylindre indiqué).` };
  }
  if (!m?.supported) {
    return { verdict: 'unclear', message: 'Le moniteur de ratés n’est pas annoncé : l’OBD ne permet pas de conclure sur les ratés.' };
  }
  if (pending === null) {
    return { verdict: 'unclear', message: 'Codes en attente (mode 07) non lus : impossible de conclure.' };
  }
  if (!m.complete) {
    return { verdict: 'unclear', message: 'Moniteur de ratés non terminé : roulez une vingtaine de minutes (ville + route) puis relisez.' };
  }
  return { verdict: 'normal', message: 'Moniteur de ratés supporté et terminé, sans code en attente : la piste du raté d’allumage est quasiment écartée.' };
}
