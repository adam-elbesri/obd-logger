import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Elm327, ElmError } from '../src/elm327/Elm327';
import { SIM_VIN, SimulatorTransport } from '../src/transport/SimulatorTransport';
import { FakeTransport, flush } from './helpers';

describe('file de commandes', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('une seule commande en vol, dans l’ordre', async () => {
    const t = new FakeTransport();
    const elm = new Elm327(t);
    const p1 = elm.send('010C');
    const p2 = elm.send('010D');
    await flush();
    expect(t.writes).toEqual(['010C\r']);

    t.receive('41 0C 1A');
    t.receive(' F8\r\r');
    await flush();
    expect(t.writes).toEqual(['010C\r']); // pas encore de prompt
    t.receive('>');
    const r1 = await p1;
    expect(r1.lines).toEqual(['41 0C 1A F8']);
    expect(r1.error).toBeNull();

    await flush();
    expect(t.writes).toEqual(['010C\r', '010D\r']);
    t.receive('NO DATA\r\r>');
    const r2 = await p2;
    expect(r2.error).toBe('NO DATA');
  });

  it('timeout configurable, puis la file continue', async () => {
    const t = new FakeTransport();
    const elm = new Elm327(t, 2000);
    const p1 = elm.send('ATZ', { timeoutMs: 5000 });
    const p2 = elm.send('010D');
    const e1 = p1.catch((e) => e);
    await flush();

    await vi.advanceTimersByTimeAsync(4999);
    expect(t.writes).toEqual(['ATZ\r']);
    await vi.advanceTimersByTimeAsync(1);
    const err = await e1;
    expect(err).toBeInstanceOf(ElmError);
    expect((err as ElmError).code).toBe('TIMEOUT');

    // Après le délai de purge, la commande suivante part.
    await vi.advanceTimersByTimeAsync(400);
    expect(t.writes).toEqual(['ATZ\r', '010D\r']);
    t.receive('41 0D 32\r\r>');
    expect((await p2).lines).toEqual(['41 0D 32']);
  });

  it('une réponse tardive juste après un timeout est ignorée', async () => {
    const t = new FakeTransport();
    const elm = new Elm327(t, 1000);
    const p1 = elm.send('010C').catch((e) => e);
    const p2 = elm.send('010D');
    await vi.advanceTimersByTimeAsync(1000);
    expect((await p1).code).toBe('TIMEOUT');
    t.receive('41 0C 1A F8\r\r>'); // réponse tardive de 010C
    await vi.advanceTimersByTimeAsync(400);
    expect(t.writes.at(-1)).toBe('010D\r');
    t.receive('41 0D 32\r\r>');
    expect((await p2).lines).toEqual(['41 0D 32']);
  });

  it('reset() rejette la commande en cours et la file', async () => {
    const t = new FakeTransport();
    const elm = new Elm327(t);
    const a = elm.send('010C').catch((e) => e.code);
    const b = elm.send('010D').catch((e) => e.code);
    await flush();
    elm.reset('DISCONNECTED');
    expect(await a).toBe('DISCONNECTED');
    expect(await b).toBe('DISCONNECTED');
    expect(elm.queueLength).toBe(0);
  });

  it("rejette si l'écriture échoue", async () => {
    const t = new FakeTransport();
    t.failWrites = true;
    const elm = new Elm327(t);
    await expect(elm.send('010C')).rejects.toMatchObject({ code: 'DISCONNECTED' });
  });

  it("retire l'écho et SEARCHING...", async () => {
    const t = new FakeTransport();
    const elm = new Elm327(t);
    const p = elm.send('0100');
    await flush();
    t.receive('0100\rSEARCHING...\r41 00 BE 3F A8 13\r\r>');
    expect((await p).lines).toEqual(['41 00 BE 3F A8 13']);
  });
});

describe('Elm327 + simulateur (bout en bout)', () => {
  it('init : version, protocole, PIDs supportés (multi-ECU), VIN', async () => {
    const sim = new SimulatorTransport({ minLatencyMs: 1, maxLatencyMs: 2, noDataRate: 0 });
    await sim.connect();
    const elm = new Elm327(sim);
    const info = await elm.init();
    expect(info.version).toBe('ELM327 v1.5');
    expect(info.protocol).toContain('CAN');
    expect(info.vin).toBe(SIM_VIN);
    for (const p of [0x04, 0x05, 0x0b, 0x0c, 0x0d, 0x0f, 0x10, 0x11, 0x2f, 0x42, 0x46]) {
      expect(info.supportedPids).toContain(p);
    }
    const rpm = await elm.queryPid(0x0c);
    expect(rpm.error).toBeNull();
    expect(rpm.value).toBeGreaterThan(500);
    const unsupported = await elm.queryPid(0x5c);
    expect(unsupported).toEqual({ value: null, error: 'NO DATA' });
    expect(info.slowLink).toBe(false);
    elm.dispose();
    await sim.disconnect();
  }, 15000);

  it('profil K-line Peugeot 107 : lent, sans MAF ni VIN, tension via ATRV', async () => {
    const sim = new SimulatorTransport({ kline: true, minLatencyMs: 1, maxLatencyMs: 2, noDataRate: 0 });
    await sim.connect();
    const elm = new Elm327(sim);
    const info = await elm.init();
    expect(info.protocol).toBe('ISO 9141-2');
    expect(info.slowLink).toBe(true);
    expect(info.vin).toBeNull();
    expect(info.supportedPids).toEqual([0x01, 0x03, 0x04, 0x05, 0x06, 0x07, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f, 0x11, 0x13, 0x14, 0x15, 0x1c, 0x20, 0x21]);
    const batt = await elm.queryPid(0x100);
    expect(batt.value).toBeGreaterThan(11);
    const stft = await elm.queryPid(0x06);
    expect(Math.abs(stft.value!)).toBeLessThan(10);
    elm.dispose();
    await sim.disconnect();
  }, 15000);
});
