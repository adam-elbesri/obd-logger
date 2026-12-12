import { Emitter, sleep } from '../util/emitter';
import { debugLog, visible } from '../util/log';
import type { Transport, TransportState } from './Transport';

/**
 * Services GATT « série » connus des clones ELM327 BLE.
 * Web Bluetooth n'autorise l'accès qu'aux services listés ici (optionalServices),
 * d'où la liste large : chaque variante du Vgate iCar Pro en expose un différent.
 */
export const KNOWN_SERVICE_UUIDS: readonly string[] = [
  '0000fff0-0000-1000-8000-00805f9b34fb', // FFF0 : FFF1 notify / FFF2 write (iCar Pro BLE courant)
  '0000ffe0-0000-1000-8000-00805f9b34fb', // FFE0 : FFE1 notify+write (modules HM-10)
  'e7810a71-73ae-499d-8c15-faa9aef0c3f2', // Vgate/Vlink (même caractéristique en notify+write)
  '000018f0-0000-1000-8000-00805f9b34fb', // 18F0 : 2AF0 notify / 2AF1 write
];

export const NAME_PREFIXES: readonly string[] = ['IOS-Vlink', 'V-LINK', 'VLINK', 'OBD', 'Vgate', 'iCar'];

/** Taille max d'un paquet ATT sans négociation de MTU (23 - 3 octets d'en-tête). */
const BLE_CHUNK_SIZE = 20;

const BACKOFF_MS = [1000, 2000, 4000, 8000, 15000, 30000];

export interface BleOptions {
  /** true : le sélecteur Chrome liste tous les appareils BLE (utile si le nom du dongle est inattendu). */
  acceptAllDevices?: boolean;
}

interface SerialChannel {
  write: BluetoothRemoteGATTCharacteristic;
  notify: BluetoothRemoteGATTCharacteristic;
}

const canWrite = (c: BluetoothRemoteGATTCharacteristic) =>
  c.properties.write || c.properties.writeWithoutResponse;
const canNotify = (c: BluetoothRemoteGATTCharacteristic) => c.properties.notify || c.properties.indicate;

function describeProps(p: BluetoothCharacteristicProperties): string {
  const names: (keyof BluetoothCharacteristicProperties)[] = [
    'read', 'write', 'writeWithoutResponse', 'notify', 'indicate',
    'broadcast', 'authenticatedSignedWrites', 'reliableWrite', 'writableAuxiliaries',
  ];
  return names.filter((n) => p[n]).join(',') || '—';
}

export function isWebBluetoothAvailable(): boolean {
  return typeof navigator !== 'undefined' && 'bluetooth' in navigator && !!navigator.bluetooth;
}

/**
 * Transport Web Bluetooth vers un dongle ELM327 BLE.
 *
 * Les caractéristiques ne sont PAS codées en dur : on parcourt les services
 * accessibles et on retient une caractéristique inscriptible + une notifiante
 * (de préférence dans le même service ; ce peut être la même).
 */
export class BleTransport implements Transport {
  readonly kind = 'ble' as const;
  private device: BluetoothDevice | null = null;
  private channel: SerialChannel | null = null;
  private _state: TransportState = 'disconnected';
  private userDisconnect = false;
  private writeChain: Promise<void> = Promise.resolve();
  private decoder = new TextDecoder('latin1');

  private readonly data = new Emitter<string>();
  private readonly lost = new Emitter<string>();
  private readonly back = new Emitter<void>();
  private readonly stateEm = new Emitter<TransportState>();

  constructor(private readonly options: BleOptions = {}) {}

  get state(): TransportState { return this._state; }
  get deviceName(): string { return this.device?.name ?? this.device?.id ?? 'BLE'; }

  onData(cb: (chunk: string) => void) { return this.data.on(cb); }
  onDisconnect(cb: (reason: string) => void) { return this.lost.on(cb); }
  onReconnect(cb: () => void) { return this.back.on(cb); }
  onStateChange(cb: (s: TransportState) => void) { return this.stateEm.on(cb); }

  private setState(s: TransportState) {
    if (s === this._state) return;
    this._state = s;
    this.stateEm.emit(s);
  }

  async connect(): Promise<void> {
    if (!isWebBluetoothAvailable()) throw new Error('Web Bluetooth indisponible dans ce navigateur.');
    this.userDisconnect = false;
    this.setState('connecting');
    try {
      const optionalServices = [...KNOWN_SERVICE_UUIDS];
      const request: RequestDeviceOptions = this.options.acceptAllDevices
        ? { acceptAllDevices: true, optionalServices }
        : { filters: NAME_PREFIXES.map((namePrefix) => ({ namePrefix })), optionalServices };
      debugLog.info(`requestDevice(${this.options.acceptAllDevices ? 'acceptAllDevices' : 'namePrefix: ' + NAME_PREFIXES.join(', ')})`);
      this.device = await navigator.bluetooth.requestDevice(request);
      debugLog.info(`Appareil choisi : "${this.device.name ?? '(sans nom)'}" id=${this.device.id}`);
      this.device.addEventListener('gattserverdisconnected', this.handleGattDisconnected);
      await this.openGatt();
      this.setState('connected');
    } catch (err) {
      this.setState('disconnected');
      this.device?.removeEventListener('gattserverdisconnected', this.handleGattDisconnected);
      if (this.device?.gatt?.connected) this.device.gatt.disconnect();
      this.device = null;
      throw err;
    }
  }

  /** Connexion GATT + découverte du canal série + abonnement aux notifications. */
  private async openGatt(): Promise<void> {
    const device = this.device;
    if (!device?.gatt) throw new Error("L'appareil ne propose pas de serveur GATT.");
    debugLog.info('Connexion GATT…');
    const server = await device.gatt.connect();
    this.channel = await this.discoverChannel(server);
    this.channel.notify.addEventListener('characteristicvaluechanged', this.handleNotification);
    await this.channel.notify.startNotifications();
    debugLog.info(
      `Canal série : write=${this.channel.write.uuid} (${this.channel.write.service.uuid}), ` +
        `notify=${this.channel.notify.uuid} (${this.channel.notify.service.uuid})`,
    );
  }

  private async discoverChannel(server: BluetoothRemoteGATTServer): Promise<SerialChannel> {
    let services: BluetoothRemoteGATTService[] = [];
    try {
      services = await server.getPrimaryServices();
    } catch (err) {
      debugLog.warn(`getPrimaryServices() a échoué : ${(err as Error).message}`);
    }
    if (services.length === 0) {
      throw new Error(
        "Aucun service GATT connu trouvé sur cet appareil. Ouvrez le panneau Debug : si votre dongle " +
          'utilise un autre UUID de service, ajoutez-le à KNOWN_SERVICE_UUIDS.',
      );
    }

    // Trie selon l'ordre de KNOWN_SERVICE_UUIDS pour privilégier les services les plus courants.
    services.sort(
      (a, b) => rank(a.uuid) - rank(b.uuid),
    );
    function rank(uuid: string) {
      const i = KNOWN_SERVICE_UUIDS.indexOf(uuid.toLowerCase());
      return i < 0 ? 99 : i;
    }

    const all: BluetoothRemoteGATTCharacteristic[] = [];
    let best: SerialChannel | null = null;
    for (const service of services) {
      debugLog.info(`Service ${service.uuid}`);
      let chars: BluetoothRemoteGATTCharacteristic[] = [];
      try {
        chars = await service.getCharacteristics();
      } catch (err) {
        debugLog.warn(`  getCharacteristics() a échoué : ${(err as Error).message}`);
        continue;
      }
      for (const c of chars) debugLog.info(`  Caractéristique ${c.uuid} [${describeProps(c.properties)}]`);
      all.push(...chars);
      if (!best) {
        // Préférence : une même caractéristique notify+write, sinon une paire dans le même service.
        const both = chars.find((c) => canWrite(c) && canNotify(c));
        const w = chars.find(canWrite);
        const n = chars.find(canNotify);
        if (both) best = { write: both, notify: both };
        else if (w && n) best = { write: w, notify: n };
      }
    }
    if (best) return best;

    // Dernier recours : paire répartie sur deux services différents.
    const w = all.find(canWrite);
    const n = all.find(canNotify);
    if (w && n) return { write: w, notify: n };
    throw new Error("Impossible d'identifier une caractéristique d'écriture et une de notification (voir Debug).");
  }

  private handleNotification = (ev: Event) => {
    const value = (ev.target as BluetoothRemoteGATTCharacteristic).value;
    if (!value) return;
    const chunk = this.decoder.decode(value);
    debugLog.add('rx', visible(chunk));
    this.data.emit(chunk);
  };

  /**
   * Perte du lien GATT. Si elle n'est pas volontaire, on tente de se reconnecter
   * au même appareil (sans repasser par le sélecteur) avec un backoff exponentiel,
   * indéfiniment tant que l'utilisateur n'a pas cliqué sur « Déconnecter ».
   */
  private handleGattDisconnected = () => {
    this.channel = null;
    if (this.userDisconnect) {
      this.setState('disconnected');
      return;
    }
    debugLog.warn('Lien BLE perdu (gattserverdisconnected).');
    this.lost.emit('gattserverdisconnected');
    void this.reconnectLoop();
  };

  private async reconnectLoop(): Promise<void> {
    if (this._state === 'reconnecting') return;
    this.setState('reconnecting');
    for (let attempt = 0; !this.userDisconnect; attempt++) {
      const delay = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)];
      debugLog.info(`Reconnexion dans ${delay / 1000} s (tentative ${attempt + 1})…`);
      await sleep(delay);
      if (this.userDisconnect || !this.device) break;
      try {
        await this.openGatt();
        debugLog.info('Lien BLE rétabli.');
        this.setState('connected');
        this.back.emit();
        return;
      } catch (err) {
        debugLog.warn(`Échec de reconnexion : ${(err as Error).message}`);
      }
    }
    this.setState('disconnected');
  }

  async disconnect(): Promise<void> {
    this.userDisconnect = true;
    const ch = this.channel;
    this.channel = null;
    if (ch) {
      ch.notify.removeEventListener('characteristicvaluechanged', this.handleNotification);
      try { await ch.notify.stopNotifications(); } catch { /* lien déjà coupé */ }
    }
    if (this.device) {
      this.device.removeEventListener('gattserverdisconnected', this.handleGattDisconnected);
      if (this.device.gatt?.connected) this.device.gatt.disconnect();
    }
    this.device = null;
    this.setState('disconnected');
    debugLog.info('Déconnecté.');
  }

  /**
   * Écrit en ASCII, découpé en paquets de 20 octets. Les écritures sont
   * sérialisées : deux opérations GATT simultanées font échouer Chrome
   * (« GATT operation already in progress »).
   */
  write(data: string): Promise<void> {
    const run = async () => {
      const ch = this.channel;
      if (!ch) throw new Error('Non connecté.');
      debugLog.add('tx', visible(data));
      const bytes = new Uint8Array(data.length);
      for (let i = 0; i < data.length; i++) bytes[i] = data.charCodeAt(i) & 0x7f;
      const noResp = ch.write.properties.writeWithoutResponse;
      for (let i = 0; i < bytes.length; i += BLE_CHUNK_SIZE) {
        const chunk = bytes.slice(i, i + BLE_CHUNK_SIZE);
        if (noResp) await ch.write.writeValueWithoutResponse(chunk);
        else await ch.write.writeValueWithResponse(chunk);
      }
    };
    const p = this.writeChain.then(run, run);
    this.writeChain = p.catch(() => undefined);
    return p;
  }
}
