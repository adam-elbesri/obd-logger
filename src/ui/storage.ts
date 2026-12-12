import { debugLog } from '../util/log';

export interface StorageInfo {
  usage: number | null;
  quota: number | null;
  persisted: boolean | null;
}

const ASKED_KEY = 'obd.persistAsked';

/**
 * Demande un stockage persistant (non effaçable automatiquement par le navigateur
 * en cas de manque de place) au premier lancement.
 */
export async function ensurePersistence(): Promise<void> {
  if (!navigator.storage?.persist) return;
  if (await navigator.storage.persisted()) return;
  if (localStorage.getItem(ASKED_KEY)) return;
  localStorage.setItem(ASKED_KEY, '1');
  const ok = await navigator.storage.persist();
  debugLog.info(`Stockage persistant : ${ok ? 'accordé' : 'refusé (installer la PWA aide Chrome à l’accorder)'}`);
}

export async function storageInfo(): Promise<StorageInfo> {
  const est = navigator.storage?.estimate ? await navigator.storage.estimate() : null;
  const persisted = navigator.storage?.persisted ? await navigator.storage.persisted() : null;
  return { usage: est?.usage ?? null, quota: est?.quota ?? null, persisted };
}
