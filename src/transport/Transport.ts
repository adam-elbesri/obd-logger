/**
 * Abstraction d'un lien série vers un ELM327 (BLE réel ou simulateur).
 * Le transport ne connaît rien du protocole : il envoie des chaînes ASCII
 * et remonte les octets reçus, fragmentés comme ils arrivent.
 */
export type TransportState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

export interface Transport {
  readonly kind: 'ble' | 'simulator';
  /** Nom lisible de l'appareil (disponible après connect()). */
  readonly deviceName: string;
  readonly state: TransportState;

  /** Ouvre la connexion. Rejette si l'utilisateur annule ou si aucun canal série n'est trouvé. */
  connect(): Promise<void>;
  /** Ferme volontairement la connexion (pas de reconnexion automatique). */
  disconnect(): Promise<void>;
  /** Envoie une chaîne ASCII brute (le `\r` final est à la charge de l'appelant). */
  write(data: string): Promise<void>;

  /** Données reçues (fragments quelconques). Renvoie une fonction de désabonnement. */
  onData(cb: (chunk: string) => void): () => void;
  /** Perte de lien inattendue (une reconnexion automatique peut suivre). */
  onDisconnect(cb: (reason: string) => void): () => void;
  /** Lien rétabli après une perte inattendue : l'ELM doit être réinitialisé. */
  onReconnect(cb: () => void): () => void;
  /** Tout changement d'état. */
  onStateChange(cb: (state: TransportState) => void): () => void;
}
