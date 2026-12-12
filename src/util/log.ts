import { Emitter } from './emitter';

export type LogDir = 'tx' | 'rx' | 'info' | 'warn' | 'error';

export interface LogEntry {
  t: number;
  dir: LogDir;
  text: string;
}

const MAX_ENTRIES = 3000;

/**
 * Journal de debug global (TX/RX bruts, infos GATT, erreurs), en anneau.
 * Affiché dans le panneau Debug.
 */
class DebugLog {
  readonly entries: LogEntry[] = [];
  readonly added = new Emitter<LogEntry>();
  readonly cleared = new Emitter<void>();

  add(dir: LogDir, text: string): void {
    const entry: LogEntry = { t: Date.now(), dir, text };
    this.entries.push(entry);
    if (this.entries.length > MAX_ENTRIES) this.entries.splice(0, this.entries.length - MAX_ENTRIES);
    this.added.emit(entry);
    if (dir === 'error') console.error('[OBD]', text);
  }

  info(text: string): void { this.add('info', text); }
  warn(text: string): void { this.add('warn', text); }
  error(text: string): void { this.add('error', text); }

  clear(): void {
    this.entries.length = 0;
    this.cleared.emit();
  }

  /** Rend visibles les caractères de contrôle (\r, \n) dans le log. */
  static visible(s: string): string {
    return s.replace(/\r/g, '\\r').replace(/\n/g, '\\n');
  }

  toText(): string {
    return this.entries
      .map((e) => `${new Date(e.t).toISOString()} ${e.dir.toUpperCase().padEnd(5)} ${e.text}`)
      .join('\n');
  }
}

export const debugLog = new DebugLog();
export const visible = DebugLog.visible;
