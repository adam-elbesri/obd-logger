import { describe, expect, it } from 'vitest';
import { PID } from '../src/elm327/pids';
import { decodeMonitors } from '../src/elm327/dtc';
import { DIAGNOSTIC_BY_ID, analyzeSamples, diagnosticDefs } from '../src/recorder/diagnostics';
import {
  ElectricalAnalyzer,
  IdleHoldAnalyzer,
  O2ResponseAnalyzer,
  PushAnalyzer,
  WarmupAnalyzer,
  misfireMonitorVerdict,
} from '../src/recorder/guidedTests';
import { PollScheduler } from '../src/recorder/Recorder';

type P = { t: number; pid: number; value: number };
const feed = (a: { update(p: P): void }, pts: P[]) => [...pts].sort((x, y) => x.t - y.t).forEach((p) => a.update(p));

describe('decodeMonitors / test 1', () => {
  it('décode moniteurs continus et non continus (allumage commandé)', () => {
    // B = 0x07 : ratés, carburant, composants supportés et terminés ; C = 0x21 : catalyseur + sondes ; D = 0x20 : sondes incomplètes.
    const r = decodeMonitors([0x00, 0x07, 0x21, 0x20])!;
    expect(r.milOn).toBe(false);
    const by = (n: string) => r.monitors.find((m) => m.name === n)!;
    expect(by('Ratés d’allumage')).toMatchObject({ supported: true, complete: true });
    expect(by('Catalyseur')).toMatchObject({ supported: true, complete: true });
    expect(by('Sondes lambda')).toMatchObject({ supported: true, complete: false });
    expect(by('EGR').supported).toBe(false);
  });

  it('voyant, nombre de codes et ratés incomplets', () => {
    const r = decodeMonitors([0x82, 0x17, 0x00, 0x00])!;
    expect(r.milOn).toBe(true);
    expect(r.dtcCount).toBe(2);
    expect(r.monitors[0]).toMatchObject({ supported: true, complete: false });
  });

  it('verdict ratés', () => {
    const done = decodeMonitors([0x00, 0x07, 0x00, 0x00])!;
    expect(misfireMonitorVerdict(done, [], []).verdict).toBe('normal');
    expect(misfireMonitorVerdict(done, ['P0302'], []).verdict).toBe('suspect');
    expect(misfireMonitorVerdict(done, null, []).verdict).toBe('unclear');
    expect(misfireMonitorVerdict(decodeMonitors([0x00, 0x17, 0, 0])!, [], []).verdict).toBe('unclear');
  });
});

describe('WarmupAnalyzer / test 2', () => {
  function run(stftAfterCl: number, odorAtS: number | null) {
    const pts: P[] = [];
    for (let s = 0; s < 400; s++) {
      const t = s * 1000;
      const cl = s >= 120;
      if (s % 5 === 0) pts.push({ t, pid: PID.COOLANT, value: 20 + s / 10 });
      pts.push({ t: t + 100, pid: PID.FUEL_SYS, value: cl ? 2 : 1 });
      pts.push({ t: t + 200, pid: PID.STFT, value: cl ? (s < 210 ? stftAfterCl : 2) : 0 });
    }
    if (odorAtS !== null) pts.push({ t: odorAtS * 1000 + 50, pid: PID.ODOR, value: 1 });
    const a = new WarmupAnalyzer();
    feed(a, pts);
    return a.report();
  }

  it('enrichissement au passage en boucle fermée + odeur simultanée → suspect', () => {
    const r = run(12, 140);
    expect(r.verdict).toBe('suspect');
    expect(r.message).toContain('c’est bien l’enrichissement');
  });

  it('correction modérée → normal', () => {
    expect(run(1, 140).verdict).toBe('normal');
  });

  it('démarrage déjà en boucle fermée → insuffisant', () => {
    const a = new WarmupAnalyzer();
    a.update({ t: 0, pid: PID.FUEL_SYS, value: 2 });
    expect(a.report().verdict).toBe('insufficient');
  });
});

/** Paliers régime : chaque palier [rpm, secondes, stft, o2(i)]. */
function stages(list: [number, number, number, (i: number) => number][], coolant = 85): P[] {
  const pts: P[] = [{ t: 0, pid: PID.COOLANT, value: coolant }];
  let t = 1000;
  for (const [rpm, dur, stft, o2] of list) {
    for (let i = 0; i < dur; i++, t += 1000) {
      pts.push({ t, pid: PID.RPM, value: rpm });
      pts.push({ t: t + 300, pid: PID.STFT, value: stft });
      pts.push({ t: t + 600, pid: PID.O2_S1, value: o2(i) });
      if (i % 3 === 0) pts.push({ t: t + 800, pid: PID.MAP, value: rpm < 1200 ? 32 : 40 });
    }
  }
  return pts;
}
const sw = (i: number) => (i % 2 ? 0.75 : 0.12);

describe('IdleHoldAnalyzer / test 3', () => {
  const analyze = (pts: P[]) => {
    const a = new IdleHoldAnalyzer();
    feed(a, pts);
    return a.report();
  };

  it('correction haute au ralenti qui revient vers 0 à 2 500 → fuite', () => {
    const r = analyze(stages([[800, 60, 12, sw], [2500, 60, 2, sw], [800, 60, 12, sw]]));
    expect(r.verdict).toBe('suspect');
    expect(r.message).toContain('fuite');
    expect(r.message).toContain('échappement');
  });

  it('correction haute partout → manque d’essence', () => {
    const r = analyze(stages([[800, 60, 12, sw], [2500, 60, 13, sw]]));
    expect(r.message).toContain('manque d’essence');
  });

  it('corrections normales → normal', () => {
    expect(analyze(stages([[800, 60, 1, sw], [2500, 60, -1, sw]])).verdict).toBe('normal');
  });

  it('régime hors palier ou trop court → insuffisant', () => {
    expect(analyze(stages([[800, 60, 1, sw], [3500, 60, 1, sw]])).verdict).toBe('insufficient');
  });
});

describe('PushAnalyzer / test 4', () => {
  function cycles(stftPushed: number, n = 3): P[] {
    const pts: P[] = [];
    let t = 0;
    for (let c = 0; c < n * 2; c++) {
      const pushed = c % 2 === 1;
      pts.push({ t, pid: PID.PUSH, value: pushed ? 1 : 0 });
      for (let i = 0; i < 20; i++) {
        const tt = t + 100 + i * 1000;
        pts.push({ t: tt, pid: PID.STFT, value: pushed ? stftPushed : 1 });
        pts.push({ t: tt + 500, pid: PID.O2_S1, value: sw(i) });
      }
      t += 20_000;
    }
    return pts;
  }

  it('la correction suit les poussées → suspect', () => {
    const a = new PushAnalyzer();
    feed(a, cycles(8));
    const r = a.report();
    expect(r.verdict).toBe('suspect');
    expect(r.details.join(' ')).toContain('3/3');
  });

  it('aucune réaction → normal', () => {
    const a = new PushAnalyzer();
    feed(a, cycles(1));
    expect(a.report().verdict).toBe('normal');
  });

  it('une seule poussée → insuffisant', () => {
    const a = new PushAnalyzer();
    feed(a, cycles(8, 1));
    expect(a.report().verdict).toBe('insufficient');
  });
});

describe('O2ResponseAnalyzer / test 5', () => {
  function blipsAndCuts(richV: number): P[] {
    const pts: P[] = [];
    let t = 0;
    const add = (rpm: number, o2: number) => {
      pts.push({ t, pid: PID.RPM, value: rpm });
      pts.push({ t: t + 250, pid: PID.O2_S1, value: o2 });
      t += 500;
    };
    for (let k = 0; k < 3; k++) {
      for (let i = 0; i < 6; i++) add(800, sw(i));
      add(2200, richV);
      add(1500, richV);
      for (let i = 0; i < 6; i++) add(800, sw(i));
      add(1500, 0.5);
      add(3000, 0.6);
      add(3000, 0.7);
      add(2200, 0.04);
      add(1300, 0.05);
    }
    return pts;
  }

  it('sonde qui monte et tombe franchement → normal', () => {
    const a = new O2ResponseAnalyzer();
    feed(a, blipsAndCuts(0.88));
    expect(a.report().verdict).toBe('normal');
  });

  it('sonde qui ne dépasse jamais 0,8 V → suspect', () => {
    const a = new O2ResponseAnalyzer();
    feed(a, blipsAndCuts(0.6).map((p) => (p.pid === PID.O2_S1 ? { ...p, value: Math.min(p.value, 0.7) } : p)));
    expect(a.report().verdict).toBe('suspect');
  });
});

describe('ElectricalAnalyzer / test 6', () => {
  function run(idleV: number, loadV: number, highV: number) {
    const a = new ElectricalAnalyzer();
    const pts: P[] = [];
    let t = 0;
    const phase = (rpm: number, v: number, n: number) => {
      for (let i = 0; i < n; i++, t += 1000) {
        pts.push({ t, pid: PID.RPM, value: rpm });
        pts.push({ t: t + 500, pid: PID.BATTERY, value: v });
      }
    };
    phase(0, 12.4, 5);
    phase(800, idleV, 15);
    pts.push({ t, pid: PID.ELEC_LOAD, value: 1 });
    phase(800, loadV, 15);
    pts.push({ t, pid: PID.ELEC_LOAD, value: 0 });
    phase(2000, highV, 15);
    feed(a, pts);
    return a.report();
  }

  it('charge correcte → normal', () => {
    expect(run(14.1, 13.8, 14.2).verdict).toBe('normal');
  });

  it('jamais au-dessus de 13,5 V → suspect (cas du relevé 12,8–13,1 V)', () => {
    const r = run(13.0, 12.8, 13.1);
    expect(r.verdict).toBe('suspect');
    expect(r.message).toContain('alternateur');
  });
});

describe('presets des tests guidés', () => {
  it('le test 4 ne lit que sonde amont et correction en boucle', () => {
    const s = new PollScheduler([PID.O2_S1, PID.STFT, PID.RPM, PID.COOLANT], diagnosticDefs(DIAGNOSTIC_BY_ID.get('push')!), { lowShare: 0.15 });
    expect(s.highPids.sort()).toEqual([PID.STFT, PID.O2_S1].sort());
  });

  it('analyzeSamples n’analyse que les tests demandés', () => {
    const r = analyzeSamples(stages([[800, 60, 1, sw], [2500, 60, -1, sw]]), ['idleHold']);
    expect(r.guided.idleHold?.verdict).toBe('normal');
    expect(r.guided.push).toBeUndefined();
  });
});
