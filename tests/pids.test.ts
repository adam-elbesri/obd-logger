import { describe, expect, it } from 'vitest';
import { DEFAULT_VEHICLE, PIDS, decodePid, estimateMaf, fuelRateLph, instantL100, isSlowProtocol, speedDensityMaf } from '../src/elm327/pids';
import { parseMode01 } from '../src/elm327/parser';

describe('décodage des PIDs', () => {
  const cases: [number, number[], number][] = [
    [0x04, [0xff], 100],
    [0x04, [0x80], (128 * 100) / 255],
    [0x05, [0x7b], 83],
    [0x05, [0x00], -40],
    [0x0b, [0x65], 101],
    [0x0c, [0x1a, 0xf8], 1726],
    [0x0d, [0x32], 50],
    [0x0f, [0x3c], 20],
    [0x10, [0x01, 0x2c], 3],
    [0x11, [0x33], 20],
    [0x2f, [0xcc], 80],
    [0x42, [0x37, 0x1a], 14.106],
    [0x46, [0x37], 15],
    [0x01, [0x83, 0x07, 0xe5, 0x00], 3],
    [0x06, [0x80], 0],
    [0x06, [0x8a], 7.8125],
    [0x07, [0x70], -12.5],
    [0x0e, [0x94], 10],
    [0x14, [0x5a, 0x80], 0.45],
    [0x15, [0x88, 0xff], 0.68],
  ];
  it.each(cases)('PID %i %j → %f', (pid, data, expected) => {
    expect(decodePid(pid, data)).toBeCloseTo(expected, 3);
  });

  it('tous les PIDs demandés sont définis', () => {
    const codes = PIDS.map((p) => p.code);
    for (const c of ['0104', '0105', '010B', '010C', '010D', '010F', '0110', '0111', '012F', '0142', '0146']) {
      expect(codes).toContain(c);
    }
    expect(codes).toContain('ATRV');
  });

  it('null si PID inconnu ou octets manquants', () => {
    expect(decodePid(0x0c, [0x1a])).toBeNull();
    expect(decodePid(0x99, [0x00])).toBeNull();
  });

  it('chaîne complète : réponse sans espaces → valeur', () => {
    const [data] = parseMode01(['410C0FA0'], 0x0c);
    expect(decodePid(0x0c, data)).toBe(1000);
  });
});

describe('consommation estimée', () => {
  it('débit (L/h) depuis le MAF', () => {
    // 10 g/s d'air → 10/14.7 g/s d'essence → ×3600/745 L/h ≈ 3.287
    expect(fuelRateLph(10)).toBeCloseTo(3.287, 2);
  });
  it('L/100 km à vitesse suffisante, null sinon', () => {
    expect(instantL100(10, 50)).toBeCloseTo(6.574, 2);
    expect(instantL100(10, 2)).toBeNull();
  });
});

describe('conso sans MAF (speed-density)', () => {
  it('ralenti d’un 1,0 L : ~2 g/s d’air', () => {
    // 800 tr/min, 30 kPa, 28 °C, 0,998 L, VE 0,85
    expect(speedDensityMaf(800, 30, 28, DEFAULT_VEHICLE)).toBeCloseTo(1.96, 1);
  });
  it('proportionnel au régime et à la pression', () => {
    const a = speedDensityMaf(2000, 50, 25, DEFAULT_VEHICLE);
    expect(speedDensityMaf(4000, 50, 25, DEFAULT_VEHICLE)).toBeCloseTo(2 * a, 6);
    expect(speedDensityMaf(2000, 100, 25, DEFAULT_VEHICLE)).toBeCloseTo(2 * a, 6);
  });
  it('estimateMaf préfère le MAF mesuré', () => {
    expect(estimateMaf({ maf: 5, rpm: 3000, map: 90 }, DEFAULT_VEHICLE)).toEqual({ maf: 5, method: 'maf' });
    expect(estimateMaf({ rpm: 800, map: 30, iat: 28 }, DEFAULT_VEHICLE)?.method).toBe('speed-density');
    expect(estimateMaf({ rpm: 800 }, DEFAULT_VEHICLE)).toBeNull();
  });
});

describe('isSlowProtocol', () => {
  it('K-line et J1850 sont lents, CAN non', () => {
    expect(isSlowProtocol('A3')).toBe(true);
    expect(isSlowProtocol('5')).toBe(true);
    expect(isSlowProtocol('A6')).toBe(false);
    expect(isSlowProtocol(null)).toBe(false);
  });
});
