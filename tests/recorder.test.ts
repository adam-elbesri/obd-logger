import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { ObdDatabase, type Sample } from '../src/db/db';
import { PollScheduler, SampleWriter, finalizeSession, recoverInterruptedSessions } from '../src/recorder/Recorder';
import { computeStats, integrateDistanceKm } from '../src/recorder/stats';
import { PID } from '../src/elm327/pids';

describe('PollScheduler', () => {
  it('ne poll que les PIDs supportés', () => {
    const s = new PollScheduler([0x0c, 0x0d, 0x05]);
    expect(s.pids.sort((a, b) => a - b)).toEqual([0x05, 0x0c, 0x0d]);
  });

  it('priorité haute en boucle, PID lent inséré quand dû, jamais deux lents de suite', () => {
    const s = new PollScheduler([0x0c, 0x0d, 0x05, 0x42]);
    const seq: number[] = [];
    let now = 0;
    for (let i = 0; i < 40; i++) { seq.push(s.next(now)!); now += 100; }
    // Au début, les lents jamais lus sont dus, mais intercalés.
    expect(seq.slice(0, 4)).toEqual([0x05, 0x0c, 0x42, 0x0d]);
    // Sur 4 s, coolant (5 s) et tension (5 s) ne reviennent pas.
    expect(seq.slice(4).filter((p) => p === 0x05 || p === 0x42)).toEqual([]);
    // Après 5 s, ils reviennent.
    const later: number[] = [];
    for (let i = 0; i < 30; i++) { later.push(s.next(now)!); now += 100; }
    expect(later).toContain(0x05);
    for (let i = 1; i < later.length; i++) {
      const lowPair = [0x05, 0x42].includes(later[i]) && [0x05, 0x42].includes(later[i - 1]);
      expect(lowPair).toBe(false);
    }
  });

  it('sans PID rapide, attend que les lents soient dus', () => {
    const s = new PollScheduler([0x05]);
    expect(s.next(0)).toBe(0x05);
    expect(s.next(100)).toBeNull();
    expect(s.next(5000)).toBe(0x05);
  });

  it('remove() retire un PID du cycle', () => {
    const s = new PollScheduler([0x0c, 0x0d]);
    s.remove(0x0d);
    expect([s.next(0), s.next(1), s.next(2)]).toEqual([0x0c, 0x0c, 0x0c]);
  });
});

describe('PollScheduler sur lien lent (K-line)', () => {
  // PIDs d'une Peugeot 107 + ATRV
  const supported = [0x01, 0x04, 0x05, 0x06, 0x07, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f, 0x11, 0x14, 0x15, 0x100];

  it('seuls régime et vitesse restent prioritaires', () => {
    const s = new PollScheduler(supported, undefined, { slowLink: true });
    expect(s.highPids).toEqual([0x0c, 0x0d]);
  });

  it('régime et vitesse reçoivent ~60 % des requêtes, MAP lue toutes les ~2 s', () => {
    const s = new PollScheduler(supported, undefined, { slowLink: true });
    const counts = new Map<number, number>();
    let now = 0;
    for (let i = 0; i < 4000; i++) { // ~16 min à 4 req/s
      const p = s.next(now)!;
      counts.set(p, (counts.get(p) ?? 0) + 1);
      now += 240;
    }
    const high = (counts.get(0x0c) ?? 0) + (counts.get(0x0d) ?? 0);
    expect(high / 4000).toBeGreaterThan(0.58);
    expect(high / 4000).toBeLessThan(0.62);
    const durationS = (4000 * 240) / 1000;
    expect(durationS / counts.get(0x0b)!).toBeLessThan(2.5); // MAP (conso sans MAF)
    expect(durationS / counts.get(0x0c)!).toBeLessThan(0.85); // régime
    // Chaque PID lent est servi régulièrement (aucun affamé).
    for (const p of supported.filter((x) => x !== 0x0c && x !== 0x0d)) expect(counts.get(p) ?? 0).toBeGreaterThan(5);
  });

  it('CAN : un lent au plus entre deux rapides (part 50 %)', () => {
    const s = new PollScheduler(supported);
    const seq = Array.from({ length: 30 }, (_, i) => s.next(i * 50)!);
    const low = new Set(supported.filter((p) => ![0x04, 0x0b, 0x0c, 0x0d, 0x11].includes(p)));
    for (let i = 1; i < seq.length; i++) expect(low.has(seq[i]) && low.has(seq[i - 1])).toBe(false);
  });
});

describe('stats', () => {
  it('distance par intégration (60 km/h pendant 1 min = 1 km)', () => {
    const pts = Array.from({ length: 61 }, (_, i) => ({ t: i * 1000, value: 60 }));
    expect(integrateDistanceKm(pts)).toBeCloseTo(1, 6);
  });

  it('conso sans MAF via speed-density', () => {
    const samples: Sample[] = [];
    for (let i = 0; i <= 600; i++) {
      samples.push({ sessionId: 1, t: i * 1000, pid: PID.SPEED, value: 50 });
      samples.push({ sessionId: 1, t: i * 1000 + 10, pid: PID.MAP, value: 50 });
      samples.push({ sessionId: 1, t: i * 1000 + 20, pid: PID.IAT, value: 25 });
      samples.push({ sessionId: 1, t: i * 1000 + 30, pid: PID.RPM, value: 2000 });
    }
    const st = computeStats(samples, 0, 600_000);
    expect(st.fuelMethod).toBe('speed-density');
    // 2000 tr/min, 50 kPa, 25 °C, 0,998 L, VE 0,85 → ~8,26 g/s → ~2,72 L/h → ~5,4 L/100 km à 50 km/h
    expect(st.avgL100!).toBeGreaterThan(5.2);
    expect(st.avgL100!).toBeLessThan(5.7);
    expect(st.fuelLitres!).toBeCloseTo(st.avgL100! * st.distanceKm / 100, 6);
  });

  it("n'intègre pas à travers une coupure > 10 s", () => {
    expect(integrateDistanceKm([{ t: 0, value: 100 }, { t: 60_000, value: 100 }])).toBe(0);
  });

  it('computeStats : moyenne, max, conso', () => {
    const samples: Sample[] = [];
    for (let i = 0; i <= 600; i++) {
      samples.push({ sessionId: 1, t: i * 1000, pid: PID.SPEED, value: 72 });
      samples.push({ sessionId: 1, t: i * 1000, pid: PID.MAF, value: 10 });
      samples.push({ sessionId: 1, t: i * 1000, pid: PID.RPM, value: 2000 + i });
    }
    const st = computeStats(samples, 0, 600_000);
    expect(st.distanceKm).toBeCloseTo(12, 6);
    expect(st.avgSpeedKmh).toBeCloseTo(72, 6);
    expect(st.maxSpeedKmh).toBe(72);
    expect(st.maxRpm).toBe(2600);
    // 10 g/s → 3.287 L/h ; à 72 km/h → 4.565 L/100 km
    expect(st.avgL100!).toBeCloseTo(4.565, 2);
  });
});

describe('SampleWriter + Dexie', () => {
  it('écrit par lots, met à jour la session, finalise et récupère une session interrompue', async () => {
    const db = new ObdDatabase('test-' + Math.random());
    const id = await db.sessions.add({
      start: 1000, end: 1000, closed: false, vin: null, protocol: null,
      supportedPids: [0x0d], notes: '', sampleCount: 0, dropouts: 0,
    });
    const w = new SampleWriter(id, db, 60_000);
    for (let i = 0; i < 50; i++) w.push({ sessionId: id, t: 1000 + i * 100, pid: PID.SPEED, value: 50 });
    expect(await db.samples.count()).toBe(0); // rien avant le flush
    await w.flush();
    expect(await db.samples.count()).toBe(50);
    let s = await db.sessions.get(id);
    expect(s!.end).toBe(1000 + 49 * 100);
    expect(s!.sampleCount).toBe(50);

    // Session laissée ouverte (onglet tué) → récupérée au démarrage.
    expect(await recoverInterruptedSessions(db)).toBe(1);
    s = await db.sessions.get(id);
    expect(s!.closed).toBe(true);
    expect(s!.stats!.maxSpeedKmh).toBe(50);
    expect(s!.notes).toContain('interrompu');

    await finalizeSession(id, db);
    await db.deleteSession(id);
    expect(await db.samples.count()).toBe(0);
    expect(await db.sessions.count()).toBe(0);
    db.close();
  });
});
