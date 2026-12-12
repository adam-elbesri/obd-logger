import { Emitter } from '../src/util/emitter';
import type { Transport, TransportState } from '../src/transport/Transport';

/** Transport factice piloté par le test : on inspecte les écritures et on injecte les réponses. */
export class FakeTransport implements Transport {
  readonly kind = 'simulator' as const;
  readonly deviceName = 'fake';
  state: TransportState = 'connected';
  readonly writes: string[] = [];
  failWrites = false;
  private readonly data = new Emitter<string>();
  private readonly lost = new Emitter<string>();
  private readonly back = new Emitter<void>();
  private readonly st = new Emitter<TransportState>();

  async connect() {}
  async disconnect() {}
  async write(s: string) {
    if (this.failWrites) throw new Error('link down');
    this.writes.push(s);
  }
  onData(cb: (c: string) => void) { return this.data.on(cb); }
  onDisconnect(cb: (r: string) => void) { return this.lost.on(cb); }
  onReconnect(cb: () => void) { return this.back.on(cb); }
  onStateChange(cb: (s: TransportState) => void) { return this.st.on(cb); }
  /** Simule la réception d'un fragment. */
  receive(chunk: string) { this.data.emit(chunk); }
}

/** Laisse s'exécuter les microtâches en attente. */
export const flush = async (n = 5) => { for (let i = 0; i < n; i++) await Promise.resolve(); };
