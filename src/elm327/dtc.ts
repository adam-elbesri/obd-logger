/**
 * Codes défaut (modes 03 / 07 / 0A) et résultats des tests embarqués (mode 06).
 *
 * Deux formats coexistent selon le protocole :
 * - anciens protocoles (ISO 9141-2, KWP, J1850) : chaque ligne contient l'octet de
 *   service puis exactement 3 codes (6 octets), complétés par des 00 00 ;
 * - CAN (ISO 15765) : octet de service, nombre de codes, puis les codes ; la réponse
 *   peut être découpée en trames ISO-TP (`00A`, `0: …`, `1: …`).
 */

import { parseHexBytes } from './parser';

const compact = (s: string) => s.replace(/\s+/g, '').toUpperCase();

/**
 * Regroupe les lignes en messages : une trame ISO-TP (ligne de longueur + lignes « N: »)
 * devient un seul message ; toute autre ligne hexa est un message à elle seule.
 */
export function assembleMessages(lines: readonly string[]): number[][] {
  const out: number[][] = [];
  let multi: number[] | null = null;
  let expected = 0;
  for (const raw of lines) {
    const c = compact(raw);
    if (/^[0-9A-F]{3}$/.test(c)) {
      // Longueur totale du message ISO-TP à venir (ex. « 00A » = 10 octets).
      multi = [];
      expected = parseInt(c, 16);
      out.push(multi);
      continue;
    }
    const framed = /^([0-9A-F]):(.*)$/.exec(c);
    if (framed) {
      const bytes = parseHexBytes(framed[2]);
      if (!bytes) continue;
      if (!multi) {
        multi = [];
        expected = 0;
        out.push(multi);
      }
      multi.push(...bytes);
      if (expected && multi.length >= expected) multi.length = expected;
      continue;
    }
    multi = null;
    const bytes = parseHexBytes(c);
    if (bytes) out.push(bytes);
  }
  return out.filter((m) => m.length > 0);
}

/** Décode un code défaut sur 2 octets (SAE J2012) ; null pour le bourrage 00 00. */
export function decodeDtc(a: number, b: number): string | null {
  if (a === 0 && b === 0) return null;
  const letter = 'PCBU'[a >> 6];
  const d1 = (a >> 4) & 0x03;
  const rest = ((a & 0x0f) << 8) | b;
  return `${letter}${d1}${rest.toString(16).padStart(3, '0').toUpperCase()}`;
}

/**
 * Codes d'une réponse aux modes 03 (mémorisés), 07 (en attente) ou 0A (permanents).
 * @param mode 0x03, 0x07 ou 0x0A
 */
export function parseDtcResponse(lines: readonly string[], mode: number): string[] {
  const service = mode + 0x40;
  const codes: string[] = [];
  for (const msg of assembleMessages(lines)) {
    const i = msg.indexOf(service);
    if (i < 0) continue;
    const body = msg.slice(i + 1);
    // CAN : compteur puis 2 octets par code (longueur impaire).
    // Ancien format : 6 octets de données par ligne (3 codes, bourrés de 00 00).
    const pairs = body.length % 2 === 1 ? body.slice(1, 1 + body[0] * 2) : body;
    for (let k = 0; k + 1 < pairs.length; k += 2) {
      const code = decodeDtc(pairs[k], pairs[k + 1]);
      if (code && !codes.includes(code)) codes.push(code);
    }
  }
  return codes;
}

/** Libellés français des codes génériques les plus courants (essence). */
export const DTC_DESCRIPTIONS: Record<string, string> = {
  P0100: 'Débitmètre d’air (MAF) : circuit',
  P0105: 'Capteur de pression d’admission (MAP) : circuit',
  P0106: 'Capteur de pression d’admission (MAP) : plage / performance',
  P0110: 'Capteur de température d’air d’admission : circuit',
  P0115: 'Capteur de température de liquide de refroidissement : circuit',
  P0120: 'Capteur de position papillon : circuit',
  P0125: 'Température insuffisante pour la régulation en boucle fermée',
  P0128: 'Thermostat : température de liquide sous le seuil (thermostat ouvert ?)',
  P0130: 'Sonde lambda amont : circuit',
  P0133: 'Sonde lambda amont : réponse lente',
  P0134: 'Sonde lambda amont : aucune activité',
  P0135: 'Sonde lambda amont : chauffage',
  P0136: 'Sonde lambda aval : circuit',
  P0141: 'Sonde lambda aval : chauffage',
  P0171: 'Mélange trop pauvre',
  P0172: 'Mélange trop riche',
  P0300: 'Ratés d’allumage aléatoires / plusieurs cylindres',
  P0301: 'Ratés d’allumage cylindre 1',
  P0302: 'Ratés d’allumage cylindre 2',
  P0303: 'Ratés d’allumage cylindre 3',
  P0304: 'Ratés d’allumage cylindre 4',
  P0325: 'Capteur de cliquetis : circuit',
  P0335: 'Capteur de position vilebrequin : circuit',
  P0340: 'Capteur de position arbre à cames : circuit',
  P0420: 'Rendement du catalyseur sous le seuil',
  P0440: 'Système d’évaporation (EVAP) : dysfonctionnement',
  P0443: 'Électrovanne de purge canister : circuit',
  P0500: 'Capteur de vitesse véhicule',
  P0505: 'Régulation du ralenti',
  P0560: 'Tension du système',
};

// --- Mode 06 -----------------------------------------------------------------

/** Identifiants supportés annoncés par une réponse 06 00 / 06 20 / … (4 derniers octets). */
export function parseMode06Supported(lines: readonly string[], base: number): number[] {
  const ids = new Set<number>();
  for (const msg of assembleMessages(lines)) {
    const i = msg.indexOf(0x46);
    if (i < 0 || msg[i + 1] !== base) continue;
    const mask = msg.slice(-4);
    if (mask.length < 4 || msg.length - i < 6) continue;
    for (let byte = 0; byte < 4; byte++) {
      for (let bit = 0; bit < 8; bit++) {
        if (mask[byte] & (0x80 >> bit)) ids.add(base + byte * 8 + bit + 1);
      }
    }
  }
  return [...ids].sort((a, b) => a - b);
}

export interface Mode06Result {
  /** MID (CAN) ou TID (anciens protocoles) interrogé. */
  id: number;
  /** TID (CAN) ou identifiant de composant (anciens protocoles). */
  test: number;
  /** Unité/échelle (CAN uniquement, UASID SAE J1979). */
  unit: number | null;
  value: number;
  min: number | null;
  max: number | null;
  pass: boolean;
}

/**
 * Décode une réponse à 06 <id>.
 * - CAN : enregistrements de 9 octets « MID TID UASID V V MIN MIN MAX MAX ».
 * - anciens protocoles : une ligne par composant « 46 TID CID V V L L », le bit 7 de
 *   CID indique si la limite est un minimum (1) ou un maximum (0).
 */
export function parseMode06(lines: readonly string[], id: number, can: boolean): Mode06Result[] {
  const out: Mode06Result[] = [];
  for (const msg of assembleMessages(lines)) {
    const i = msg.indexOf(0x46);
    if (i < 0 || msg[i + 1] !== id) continue;
    const body = msg.slice(i + 1);
    const w = (k: number) => body[k] * 256 + body[k + 1];
    if (can) {
      for (let k = 0; k + 9 <= body.length; k += 9) {
        if (body[k] !== id) break;
        const value = w(k + 3);
        const min = w(k + 5);
        const max = w(k + 7);
        out.push({ id, test: body[k + 1], unit: body[k + 2], value, min, max, pass: value >= min && value <= max });
      }
    } else if (body.length >= 6) {
      const cid = body[1];
      const value = w(2);
      const limit = w(4);
      const isMin = (cid & 0x80) !== 0;
      out.push({
        id,
        test: cid & 0x7f,
        unit: null,
        value,
        min: isMin ? limit : null,
        max: isMin ? null : limit,
        pass: isMin ? value >= limit : value <= limit,
      });
    }
  }
  return out;
}

/** Compteurs de ratés par cylindre (CAN : MID A2… = cylindre 1…, TID 0B / 0C). */
export interface MisfireCounts {
  cylinder: number;
  /** Moyenne pondérée sur les 10 derniers cycles de conduite (TID 0B). */
  ewma10: number | null;
  /** Ratés du dernier cycle / cycle en cours (TID 0C). */
  lastCycle: number | null;
}

export function misfireCounts(results: readonly Mode06Result[]): MisfireCounts[] {
  const byCyl = new Map<number, MisfireCounts>();
  for (const r of results) {
    if (r.id < 0xa2 || r.id > 0xad) continue;
    const cylinder = r.id - 0xa1;
    const m = byCyl.get(cylinder) ?? { cylinder, ewma10: null, lastCycle: null };
    if (r.test === 0x0b) m.ewma10 = r.value;
    if (r.test === 0x0c) m.lastCycle = r.value;
    byCyl.set(cylinder, m);
  }
  return [...byCyl.values()].sort((a, b) => a.cylinder - b.cylinder);
}

/** Libellé lisible d'un identifiant mode 06. */
export function describeMode06Id(id: number, can: boolean): string {
  if (!can) {
    const legacy: Record<number, string> = {
      0x01: 'Sonde lambda : seuil riche → pauvre',
      0x02: 'Sonde lambda : seuil pauvre → riche',
      0x03: 'Sonde lambda : tension basse (temps de bascule)',
      0x04: 'Sonde lambda : tension haute (temps de bascule)',
      0x05: 'Sonde lambda : temps de bascule riche → pauvre',
      0x06: 'Sonde lambda : temps de bascule pauvre → riche',
      0x07: 'Sonde lambda : tension minimale',
      0x08: 'Sonde lambda : tension maximale',
      0x09: 'Sonde lambda : temps entre transitions',
      0x0a: 'Sonde lambda : période',
    };
    return legacy[id] ?? `Test constructeur TID ${hex(id)}`;
  }
  if (id >= 0x01 && id <= 0x10) return `Sonde lambda (MID ${hex(id)})`;
  if (id >= 0x21 && id <= 0x24) return `Catalyseur (MID ${hex(id)})`;
  if (id >= 0x31 && id <= 0x38) return `EGR / VVT (MID ${hex(id)})`;
  if (id >= 0x39 && id <= 0x3d) return `EVAP (MID ${hex(id)})`;
  if (id >= 0x41 && id <= 0x50) return `Chauffage sonde lambda (MID ${hex(id)})`;
  if (id === 0xa1) return 'Ratés d’allumage : général';
  if (id >= 0xa2 && id <= 0xad) return `Ratés d’allumage : cylindre ${id - 0xa1}`;
  return `MID ${hex(id)}`;
}

const hex = (b: number) => b.toString(16).padStart(2, '0').toUpperCase();

// --- Moniteurs de disponibilité (mode 01 PID 01) ------------------------------

export interface MonitorStatus {
  name: string;
  supported: boolean;
  /** Test terminé depuis le dernier effacement des codes. */
  complete: boolean;
}

export interface MonitorReport {
  milOn: boolean;
  dtcCount: number;
  /** Moteur à allumage par compression (diesel). */
  compression: boolean;
  monitors: MonitorStatus[];
}

const CONTINUOUS = ['Ratés d’allumage', 'Système carburant', 'Composants'];
const SPARK = ['Catalyseur', 'Catalyseur chauffé', 'Système d’évaporation (canister)', 'Air secondaire', 'Climatisation', 'Sondes lambda', 'Chauffage des sondes lambda', 'EGR'];
const COMPRESSION = ['Catalyseur NMHC', 'Post-traitement NOx', '—', 'Pression de suralimentation', '—', 'Capteur gaz d’échappement', 'Filtre à particules', 'EGR / VVT'];

/**
 * Décode la réponse au PID 01 (4 octets A B C D, SAE J1979) : voyant, nombre de codes,
 * moniteurs continus (octet B : bits 0–2 supportés, 4–6 incomplets) et non continus
 * (octet C : supportés, octet D : incomplets).
 */
export function decodeMonitors(d: readonly number[]): MonitorReport | null {
  if (d.length < 4) return null;
  const [a, b, c, dd] = d;
  const compression = (b & 0x08) !== 0;
  const monitors: MonitorStatus[] = CONTINUOUS.map((name, i) => ({
    name,
    supported: (b & (1 << i)) !== 0,
    complete: (b & (1 << (i + 4))) === 0,
  }));
  (compression ? COMPRESSION : SPARK).forEach((name, i) => {
    if (name === '—') return;
    monitors.push({ name, supported: (c & (1 << i)) !== 0, complete: (dd & (1 << i)) === 0 });
  });
  return { milOn: (a & 0x80) !== 0, dtcCount: a & 0x7f, compression, monitors };
}
