import { describe, expect, it } from 'vitest';
import { samplesToWideCsv } from '../src/export/csv';
import { sessionToJson } from '../src/export/json';
import { PID } from '../src/elm327/pids';
import type { Sample, Session } from '../src/db/db';

const T0 = Date.UTC(2026, 11, 9, 15, 0, 0);
const s = (dt: number, pid: number, value: number): Sample => ({ sessionId: 1, t: T0 + dt, pid, value });

describe('export CSV large', () => {
  it('une ligne par pas de 100 ms, une colonne par PID présent, cellules vides sinon', () => {
    const csv = samplesToWideCsv([
      s(0, PID.RPM, 800),
      s(40, PID.SPEED, 0), // même pas de 100 ms que 0
      s(130, PID.RPM, 812.5),
      s(260, PID.COOLANT, 45),
    ]);
    const lines = csv.trim().split('\r\n');
    expect(lines[0]).toBe('timestamp_ms,datetime_utc,elapsed_s,coolant_temp [°C],rpm [tr/min],speed [km/h]');
    expect(lines).toHaveLength(4);
    expect(lines[1]).toBe(`${T0},2026-12-09T15:00:00.000Z,0.0,,800,0`);
    expect(lines[2]).toBe(`${T0 + 100},2026-12-09T15:00:00.100Z,0.1,,812.5,`);
    expect(lines[3]).toBe(`${T0 + 300},2026-12-09T15:00:00.300Z,0.3,45,,`);
  });

  it('la dernière valeur d’un même pas l’emporte, lignes triées', () => {
    const csv = samplesToWideCsv([s(220, PID.SPEED, 10), s(0, PID.SPEED, 5), s(180, PID.SPEED, 9)]);
    const rows = csv.trim().split('\r\n').slice(1).map((l) => l.split(',').at(-1));
    expect(rows).toEqual(['5', '10']);
  });

  it('ajoute la conso estimée si MAF et vitesse présents', () => {
    const csv = samplesToWideCsv([s(0, PID.SPEED, 50), s(30, PID.MAF, 10), s(100, PID.SPEED, 2)]);
    const lines = csv.trim().split('\r\n');
    expect(lines[0].endsWith('fuel_l100km_estimated [L/100km]')).toBe(true);
    expect(lines[1].split(',').at(-1)).toBe('6.57');
    expect(lines[2].split(',').at(-1)).toBe(''); // trop lent
  });

  it('conso estimée sans MAF (régime + MAP)', () => {
    const csv = samplesToWideCsv([s(0, PID.SPEED, 50), s(10, PID.MAP, 50), s(20, PID.RPM, 2000)]);
    const lines = csv.trim().split('\r\n');
    expect(lines[0].endsWith('fuel_l100km_estimated [L/100km]')).toBe(true);
    const v = parseFloat(lines[1].split(',').at(-1)!);
    expect(v).toBeGreaterThan(5.2);
    expect(v).toBeLessThan(5.7);
  });

  it('séparateur configurable et export vide', () => {
    expect(samplesToWideCsv([], { separator: ';' })).toBe('timestamp_ms;datetime_utc;elapsed_s\r\n');
  });
});

describe('export JSON', () => {
  it('contient la session, les PIDs et les échantillons bruts', () => {
    const session: Session = {
      id: 1, start: T0, end: T0 + 1000, closed: true, vin: null, protocol: null,
      supportedPids: [0x0c], notes: 'test', sampleCount: 1, dropouts: 0,
    };
    const parsed = JSON.parse(sessionToJson(session, [s(0, PID.RPM, 900)]));
    expect(parsed.format).toBe('obd-logger-session');
    expect(parsed.session.notes).toBe('test');
    expect(parsed.pids[0]).toMatchObject({ pid: 12, code: '010C', unit: 'tr/min' });
    expect(parsed.samples).toEqual([{ t: T0, pid: 12, value: 900 }]);
  });
});
