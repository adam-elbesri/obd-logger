import { debugLog } from './log';

/**
 * Maintient l'écran allumé pendant l'enregistrement (Screen Wake Lock API).
 * Le verrou est relâché par le navigateur quand l'onglet passe en arrière-plan :
 * on le redemande au retour au premier plan.
 */
export class WakeLockKeeper {
  private sentinel: WakeLockSentinel | null = null;
  private wanted = false;

  constructor() {
    document.addEventListener('visibilitychange', () => {
      if (this.wanted && document.visibilityState === 'visible') void this.acquire();
    });
  }

  get supported(): boolean {
    return 'wakeLock' in navigator;
  }

  get active(): boolean {
    return !!this.sentinel && !this.sentinel.released;
  }

  async enable(): Promise<void> {
    this.wanted = true;
    await this.acquire();
  }

  async disable(): Promise<void> {
    this.wanted = false;
    const s = this.sentinel;
    this.sentinel = null;
    if (s && !s.released) await s.release();
  }

  private async acquire(): Promise<void> {
    if (!this.supported || this.active) return;
    try {
      this.sentinel = await navigator.wakeLock.request('screen');
      debugLog.info('Wake lock écran actif.');
    } catch (err) {
      debugLog.warn(`Wake lock refusé : ${(err as Error).message}`);
    }
  }
}
