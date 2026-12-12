import { describe, expect, it } from 'vitest';
import {
  assembleMessages,
  decodeDtc,
  misfireCounts,
  parseDtcResponse,
  parseMode06,
  parseMode06Supported,
} from '../src/elm327/dtc';
import { Elm327, readDtcs, readMode06 } from '../src/elm327/Elm327';
import { SimulatorTransport } from '../src/transport/SimulatorTransport';

describe('decodeDtc', () => {
  it('décode lettre et chiffres', () => {
    expect(decodeDtc(0x03, 0x01)).toBe('P0301');
    expect(decodeDtc(0x01, 0x71)).toBe('P0171');
    expect(decodeDtc(0x41, 0x23)).toBe('C0123');
    expect(decodeDtc(0x9a, 0xbc)).toBe('B1ABC');
    expect(decodeDtc(0xc1, 0x00)).toBe('U0100');
    expect(decodeDtc(0, 0)).toBeNull();
  });
});

describe('parseDtcResponse', () => {
  it('ancien format K-line : 3 codes par ligne, bourrage ignoré, plusieurs lignes', () => {
    expect(parseDtcResponse(['47 03 01 00 00 00 00'], 0x07)).toEqual(['P0301']);
    expect(parseDtcResponse(['43 01 71 03 00 04 20', '43 03 02 00 00 00 00'], 0x03)).toEqual(['P0171', 'P0300', 'P0420', 'P0302']);
    expect(parseDtcResponse(['43 00 00 00 00 00 00'], 0x03)).toEqual([]);
  });

  it('CAN : compteur puis codes, trame unique ou ISO-TP', () => {
    expect(parseDtcResponse(['43 00'], 0x03)).toEqual([]);
    expect(parseDtcResponse(['47 01 03 01'], 0x07)).toEqual(['P0301']);
    expect(parseDtcResponse(['00C', '0: 43 05 01 71 03 00', '1: 03 01 03 02 04 20'], 0x03)).toEqual([
      'P0171', 'P0300', 'P0301', 'P0302', 'P0420',
    ]);
  });

  it('sans espaces (ATS0)', () => {
    expect(parseDtcResponse(['47030100000000'], 0x07)).toEqual(['P0301']);
  });
});

describe('assembleMessages', () => {
  it('tronque le message ISO-TP à la longueur annoncée', () => {
    expect(assembleMessages(['008', '0: 01 02 03 04 05 06', '1: 07 08 00 00 00 00 00'])).toEqual([[1, 2, 3, 4, 5, 6, 7, 8]]);
  });
});

describe('mode 06', () => {
  it('liste des identifiants supportés', () => {
    expect(parseMode06Supported(['46 00 E0 00 00 00'], 0)).toEqual([1, 2, 3]);
    expect(parseMode06Supported(['46 A0 F8 00 00 00'], 0xa0)).toEqual([0xa1, 0xa2, 0xa3, 0xa4, 0xa5]);
  });

  it('ancien format : limite min/max selon le bit 7 du CID', () => {
    expect(parseMode06(['46 01 01 00 96 00 C8'], 0x01, false)).toEqual([
      { id: 1, test: 1, unit: null, value: 150, min: null, max: 200, pass: true },
    ]);
    expect(parseMode06(['46 02 81 00 20 00 32'], 0x02, false)[0]).toMatchObject({ min: 50, max: null, pass: false });
  });

  it('CAN : enregistrements multiples et compteurs de ratés', () => {
    const lines = ['013', '0: 46 A2 0B 24 00 0C', '1: 00 00 FF FF A2 0C 24', '2: 00 03 00 00 FF FF 00'];
    const res = parseMode06(lines, 0xa2, true);
    expect(res).toHaveLength(2);
    expect(misfireCounts(res)).toEqual([{ cylinder: 1, ewma10: 12, lastCycle: 3 }]);
  });
});

describe('lecture de bout en bout avec le simulateur', () => {
  for (const kline of [false, true]) {
    it(`${kline ? 'K-line' : 'CAN'} : 03, 07 et 06`, async () => {
      const t = new SimulatorTransport({ kline, minLatencyMs: 0, maxLatencyMs: 0, noDataRate: 0 });
      await t.connect();
      const elm = new Elm327(t);
      await elm.init(false);
      expect(elm.isCan).toBe(!kline);
      expect((await readDtcs(elm, '03')).codes).toEqual([]);
      expect((await readDtcs(elm, '07')).codes).toEqual(['P0301']);
      const m6 = await readMode06(elm);
      expect(m6.can).toBe(!kline);
      if (kline) {
        expect(m6.supported).toEqual([1, 2, 3]);
        expect(m6.results).toHaveLength(3);
      } else {
        expect(misfireCounts(m6.results)).toEqual([
          { cylinder: 1, ewma10: 12, lastCycle: 3 },
          { cylinder: 2, ewma10: 0, lastCycle: 0 },
          { cylinder: 3, ewma10: 0, lastCycle: 0 },
          { cylinder: 4, ewma10: 0, lastCycle: 0 },
        ]);
      }
      await t.disconnect();
    }, 20000);
  }
});
