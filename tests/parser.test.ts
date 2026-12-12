import { describe, expect, it } from 'vitest';
import {
  ResponseAccumulator,
  cleanLines,
  detectError,
  parseElmVersion,
  parseHexBytes,
  parseMode01,
  parseSupportedBitmask,
  parseSupportedResponse,
  parseVin,
  parseVoltage,
} from '../src/elm327/parser';

describe('ResponseAccumulator', () => {
  it('reassemble une réponse fragmentée jusqu’au prompt', () => {
    const acc = new ResponseAccumulator();
    expect(acc.push('41 0C')).toEqual([]);
    expect(acc.push(' 1A ')).toEqual([]);
    expect(acc.push('F8\r\r')).toEqual([]);
    expect(acc.push('>')).toEqual(['41 0C 1A F8\r\r']);
    expect(acc.pending).toBe('');
  });

  it('gère plusieurs réponses dans un même fragment et un reliquat', () => {
    const acc = new ResponseAccumulator();
    expect(acc.push('OK\r\r>41 0D 32\r\r>41')).toEqual(['OK\r\r', '41 0D 32\r\r']);
    expect(acc.pending).toBe('41');
  });

  it('ignore les octets NUL parasites', () => {
    const acc = new ResponseAccumulator();
    expect(acc.push('\0OK\r>\0')).toEqual(['OK\r']);
  });
});

describe('cleanLines', () => {
  it('retire écho, SEARCHING... et lignes vides, avec \\r ou \\r\\n', () => {
    expect(cleanLines('0100\rSEARCHING...\r\n41 00 BE 3F A8 13\r\n\r\n', '0100')).toEqual(['41 00 BE 3F A8 13']);
  });
  it('retire BUS INIT: ...OK', () => {
    expect(cleanLines('BUS INIT: ...OK\r41 0D 00\r')).toEqual(['41 0D 00']);
  });
  it("garde BUS INIT: ...ERROR pour qu'il soit détecté", () => {
    const lines = cleanLines('BUS INIT: ...ERROR\r');
    expect(detectError(lines)).toBe('BUS INIT ERROR');
  });
});

describe('detectError', () => {
  it.each([
    ['NO DATA', 'NO DATA'],
    ['NODATA', 'NO DATA'],
    ['?', '?'],
    ['STOPPED', 'STOPPED'],
    ['UNABLE TO CONNECT', 'UNABLE TO CONNECT'],
    ['CAN ERROR', 'CAN ERROR'],
    ['BUS ERROR', 'BUS ERROR'],
    ['BUFFER FULL', 'BUFFER FULL'],
    ['7F 01 12', 'NEGATIVE RESPONSE'],
  ])('reconnaît %s', (line, code) => {
    expect(detectError([line])).toBe(code);
  });

  it('réponse vide = NO DATA', () => {
    expect(detectError([])).toBe('NO DATA');
  });

  it("pas d'erreur s'il y a au moins une ligne de données", () => {
    expect(detectError(['41 0C 1A F8', 'NO DATA'])).toBeNull();
    expect(detectError(['410C1AF8'])).toBeNull();
  });
});

describe('parseHexBytes', () => {
  it('avec et sans espaces', () => {
    expect(parseHexBytes('41 0C 1A F8')).toEqual([0x41, 0x0c, 0x1a, 0xf8]);
    expect(parseHexBytes('410c1af8')).toEqual([0x41, 0x0c, 0x1a, 0xf8]);
  });
  it('rejette le non-hexa et les longueurs impaires', () => {
    expect(parseHexBytes('NO DATA')).toBeNull();
    expect(parseHexBytes('410')).toBeNull();
    expect(parseHexBytes('')).toBeNull();
  });
});

describe('parseMode01', () => {
  it('extrait les données du bon PID', () => {
    expect(parseMode01(['41 0C 1A F8'], 0x0c)).toEqual([[0x1a, 0xf8]]);
  });
  it('multi-ECU : une entrée par ligne correspondante', () => {
    expect(parseMode01(['41 0D 32', '41 0D 33'], 0x0d)).toEqual([[0x32], [0x33]]);
  });
  it('ignore les lignes d’un autre PID ou non hexa', () => {
    expect(parseMode01(['41 0D 32', 'SEARCHING...', '41 05 7B'], 0x05)).toEqual([[0x7b]]);
    expect(parseMode01(['7F 01 12'], 0x0c)).toEqual([]);
  });
});

describe('PIDs supportés', () => {
  it('décode un bitmask (exemple classique BE 1F A8 13)', () => {
    expect(parseSupportedBitmask(0x00, [0xbe, 0x1f, 0xa8, 0x13])).toEqual([
      0x01, 0x03, 0x04, 0x05, 0x06, 0x07, 0x0c, 0x0d, 0x0e, 0x0f, 0x10, 0x11, 0x13, 0x15, 0x1c, 0x1f, 0x20,
    ]);
  });
  it('applique la base (0x20, 0x40)', () => {
    expect(parseSupportedBitmask(0x20, [0x80, 0, 0, 0x01])).toEqual([0x21, 0x40]);
    expect(parseSupportedBitmask(0x40, [0x40, 0, 0, 0])).toEqual([0x42]);
  });
  it('fait l’union des ECU', () => {
    expect(parseSupportedResponse(['41 00 80 00 00 00', '4100 40 00 00 01'], 0)).toEqual([0x01, 0x02, 0x20]);
  });
});

describe('parseVin', () => {
  it('CAN multi-trames avec espaces', () => {
    const lines = [
      '014',
      '0: 49 02 01 31 47 31',
      '1: 4A 43 35 34 34 34 52',
      '2: 37 32 35 32 33 36 37',
    ];
    expect(parseVin(lines)).toBe('1G1JC5444R7252367');
  });
  it('CAN multi-trames sans espaces', () => {
    expect(parseVin(['014', '0:490201314731', '1:4A433534343452', '2:37323532333637'])).toBe('1G1JC5444R7252367');
  });
  it('protocole ancien (lignes 49 02 0N)', () => {
    const lines = [
      '49 02 01 00 00 00 31',
      '49 02 02 47 31 4A 43',
      '49 02 03 35 34 34 34',
      '49 02 04 52 37 32 35',
      '49 02 05 32 33 36 37',
    ];
    expect(parseVin(lines)).toBe('1G1JC5444R7252367');
  });
  it('null si illisible', () => {
    expect(parseVin(['NO DATA'])).toBeNull();
    expect(parseVin([])).toBeNull();
  });
});

describe('parseElmVersion', () => {
  it('lit la bannière ATZ', () => {
    expect(parseElmVersion(['ELM327 v1.5'])).toBe('ELM327 v1.5');
    expect(parseElmVersion(['ATZ', 'ELM327 v2.1'])).toBe('ELM327 v2.1');
    expect(parseElmVersion(['OK'])).toBeNull();
  });
});

describe('parseVoltage (ATRV)', () => {
  it('lit la tension', () => {
    expect(parseVoltage(['12.6V'])).toBe(12.6);
    expect(parseVoltage(['14,1 V'])).toBe(14.1);
    expect(parseVoltage(['?'])).toBeNull();
  });
});
