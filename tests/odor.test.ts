import { describe, expect, it } from 'vitest';
import { PID } from '../src/elm327/pids';
import { analyzeOdor } from '../src/recorder/odor';
import { samplesToWideCsv } from '../src/export/csv';

type P = { t: number; pid: number; value: number };

/** Trajet : chaque seconde une vitesse et un régime ; `cond(i)` donne l'état. */
function trip(seconds: number, cond: (i: number) => { speed: number; coolant: number; rpm?: number }, events: P[] = []): P[] {
  const pts: P[] = [...events];
  for (let i = 0; i < seconds; i++) {
    const c = cond(i);
    pts.push({ t: i * 1000, pid: PID.COOLANT, value: c.coolant });
    pts.push({ t: i * 1000 + 1, pid: PID.RPM, value: c.rpm ?? 850 });
    pts.push({ t: i * 1000 + 2, pid: PID.SPEED, value: c.speed });
  }
  return pts.sort((a, b) => a.t - b.t);
}

describe('analyzeOdor', () => {
  it('null sans signalement', () => {
    expect(analyzeOdor(trip(10, () => ({ speed: 0, coolant: 80 })))).toBeNull();
  });

  it('odeur à l’arrêt seulement → piste échappement/arrêt', () => {
    // 0–119 s arrêt avec odeur, 120–239 s roulage sans odeur
    const ev: P[] = [
      { t: 0, pid: PID.ODOR, value: 1 },
      { t: 120_000, pid: PID.ODOR, value: 0 },
    ];
    const r = analyzeOdor(trip(240, (i) => ({ speed: i < 120 ? 0 : 50, coolant: 85 }), ev))!;
    const stopped = r.buckets.find((b) => b.bucket === 'stopped')!;
    const moving = r.buckets.find((b) => b.bucket === 'moving')!;
    expect(stopped.odorPct).toBeGreaterThan(95);
    expect(moving.odorPct).toBeLessThan(5);
    expect(r.hints.some((h) => h.includes('surtout à l’arrêt'))).toBe(true);
    expect(r.events).toHaveLength(2);
  });

  it('recyclage qui fait disparaître l’odeur → prise d’air extérieur', () => {
    const ev: P[] = [
      { t: 0, pid: PID.RECIRC, value: 0 },
      { t: 0, pid: PID.ODOR, value: 2 },
      { t: 120_000, pid: PID.RECIRC, value: 1 },
      { t: 150_000, pid: PID.ODOR, value: 0 },
    ];
    const r = analyzeOdor(trip(300, () => ({ speed: 40, coolant: 85 }), ev))!;
    expect(r.buckets.find((b) => b.bucket === 'recircOff')!.strongMs).toBeGreaterThan(110_000);
    expect(r.hints.some((h) => h.includes('prise d’air extérieur'))).toBe(true);
  });

  it('odeur moteur coupé → pas l’échappement', () => {
    const ev: P[] = [{ t: 0, pid: PID.ODOR, value: 1 }];
    const r = analyzeOdor(trip(120, () => ({ speed: 0, coolant: 30, rpm: 0 }), ev))!;
    expect(r.hints.some((h) => h.includes('moteur coupé'))).toBe(true);
  });

  it('les événements apparaissent dans le CSV', () => {
    const csv = samplesToWideCsv([{ sessionId: 1, t: 0, pid: PID.ODOR, value: 2 }, { sessionId: 1, t: 0, pid: PID.SPEED, value: 0 }]);
    expect(csv.split('\r\n')[0]).toContain('odor_report');
  });
});
