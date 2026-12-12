import { describe, expect, it } from 'vitest';
import { PID } from '../src/elm327/pids';
import { ExhaustAnalyzer, IntakeAnalyzer, analyzeSamples, diagnosticDefs, DIAGNOSTIC_BY_ID } from '../src/recorder/diagnostics';
import { PollScheduler } from '../src/recorder/Recorder';

/** Ralenti simulé : 1 cycle/s (régime, sonde aval, sonde amont, STFT), coolant 82 °C. */
function idle(seconds: number, downstream: (i: number) => number, start = 0, rpm = 830) {
  const pts: { t: number; pid: number; value: number }[] = [{ t: start, pid: PID.COOLANT, value: 82 }];
  for (let i = 0; i < seconds; i++) {
    const t = start + i * 1000;
    pts.push({ t, pid: PID.RPM, value: rpm });
    pts.push({ t: t + 250, pid: PID.O2_S2, value: downstream(i) });
    pts.push({ t: t + 500, pid: PID.O2_S1, value: i % 2 ? 0.8 : 0.1 });
    pts.push({ t: t + 750, pid: PID.STFT, value: 2 });
  }
  return pts;
}

describe('ExhaustAnalyzer', () => {
  it('ralenti stable avec sonde aval riche → normal', () => {
    const a = new ExhaustAnalyzer();
    idle(180, () => 0.7).forEach((p) => a.update(p));
    const r = a.report();
    expect(r.verdict).toBe('normal');
    expect(r.upstreamSwitching).toBe(true);
    // Les 10 premières secondes ne comptent pas (stabilisation).
    expect(r.stableIdleMs).toBeGreaterThan(165_000);
    expect(r.stableIdleMs).toBeLessThan(171_000);
  });

  it('sonde aval pauvre au ralenti stable → suspect', () => {
    const a = new ExhaustAnalyzer();
    idle(180, () => 0.08).forEach((p) => a.update(p));
    expect(a.report().verdict).toBe('suspect');
  });

  it('les lectures juste après une décélération ne comptent pas', () => {
    const a = new ExhaustAnalyzer();
    // 30 s à 2000 tr/min (décélération), puis ralenti : 8 s pauvres puis riche.
    for (let i = 0; i < 30; i++) a.update({ t: i * 1000, pid: PID.RPM, value: 2000 });
    idle(120, (i) => (i < 8 ? 0.02 : 0.7), 30_000).forEach((p) => a.update(p));
    const r = a.report();
    expect(r.downstreamLeanPct).toBe(0);
    expect(r.verdict).toBe('normal');
  });

  it('moteur froid ou ralenti trop court → insuffisant', () => {
    const cold = new ExhaustAnalyzer();
    cold.update({ t: 0, pid: PID.COOLANT, value: 40 });
    idle(180, () => 0.7, 1).slice(1).forEach((p) => cold.update(p));
    expect(cold.report().verdict).toBe('insufficient');
    const short = new ExhaustAnalyzer();
    idle(40, () => 0.7).forEach((p) => short.update(p));
    expect(short.report().verdict).toBe('insufficient');
  });
});

describe('IntakeAnalyzer', () => {
  function pull(map: number) {
    const a = new IntakeAnalyzer();
    a.update({ t: 0, pid: PID.RPM, value: 0 });
    a.update({ t: 1, pid: PID.MAP, value: 101 }); // pression atmosphérique
    for (let i = 0; i < 6; i++) {
      a.update({ t: 1000 + i, pid: PID.RPM, value: 3000 + i * 400 });
      a.update({ t: 1000 + i, pid: PID.THROTTLE, value: 80 });
      a.update({ t: 1000 + i, pid: PID.MAP, value: map });
    }
    return a.report();
  }
  it('écart faible → normal, écart fort → suspect', () => {
    expect(pull(97).verdict).toBe('normal');
    expect(pull(92).verdict).toBe('unclear');
    expect(pull(85).verdict).toBe('suspect');
    expect(pull(85).baroKpa).toBe(101);
  });
  it('sans pied au plancher → insuffisant', () => {
    const a = new IntakeAnalyzer();
    a.update({ t: 0, pid: PID.RPM, value: 2000 });
    a.update({ t: 0, pid: PID.THROTTLE, value: 20 });
    a.update({ t: 0, pid: PID.MAP, value: 60 });
    expect(a.report().verdict).toBe('insufficient');
  });
});

describe('mode diagnostic : polling', () => {
  it('ne lit que le groupe choisi, ~1 lecture/s par PID en K-line', () => {
    const preset = DIAGNOSTIC_BY_ID.get('exhaust')!;
    const supported = [0x05, 0x06, 0x0c, 0x0d, 0x14, 0x15, 0x100, 0x0b, 0x11];
    const s = new PollScheduler(supported, diagnosticDefs(preset), { lowShare: 0.15 });
    const counts = new Map<number, number>();
    let now = 0;
    for (let i = 0; i < 1000; i++) { const p = s.next(now)!; counts.set(p, (counts.get(p) ?? 0) + 1); now += 240; }
    expect(counts.has(0x0b)).toBe(false);
    expect(counts.has(0x11)).toBe(false);
    const durationS = 240;
    for (const p of [PID.O2_S2, PID.O2_S1, PID.STFT, PID.RPM]) expect(durationS / counts.get(p)!).toBeLessThan(1.2);
  });

  it('analyzeSamples sur un trajet', () => {
    const r = analyzeSamples(idle(180, () => 0.7));
    expect(r.exhaust?.verdict).toBe('normal');
    expect(r.intake).toBeNull();
  });
});
