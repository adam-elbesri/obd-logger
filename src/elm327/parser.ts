/**
 * Fonctions pures de parsing des réponses ELM327.
 *
 * Rappel du protocole : l'ELM327 répond par des lignes terminées par `\r`
 * (plus `\n` si ATL1), puis affiche le prompt `>` quand il est prêt à
 * recevoir la commande suivante. En BLE, ces octets arrivent en fragments
 * arbitraires (souvent 20 octets) : on accumule jusqu'au `>`.
 */

/**
 * Accumule les fragments reçus et renvoie les réponses complètes (texte avant chaque `>`).
 */
export class ResponseAccumulator {
  private buffer = '';

  /** Ajoute un fragment ; renvoie 0..n réponses complètes, dans l'ordre. */
  push(chunk: string): string[] {
    // Certains clones émettent des octets NUL parasites.
    this.buffer += chunk.replace(/\0/g, '');
    const out: string[] = [];
    let idx: number;
    while ((idx = this.buffer.indexOf('>')) >= 0) {
      out.push(this.buffer.slice(0, idx));
      this.buffer = this.buffer.slice(idx + 1);
    }
    return out;
  }

  /** Contenu reçu mais pas encore terminé par `>`. */
  get pending(): string {
    return this.buffer;
  }

  reset(): void {
    this.buffer = '';
  }
}

/** Découpe une réponse brute en lignes non vides, sans espaces de bord. */
export function splitLines(raw: string): string[] {
  return raw
    .split(/[\r\n]+/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

const compact = (s: string) => s.replace(/\s+/g, '').toUpperCase();

/**
 * Lignes utiles d'une réponse : retire l'écho de la commande (si ATE1),
 * les messages d'attente `SEARCHING...` et `BUS INIT: ...OK`.
 */
export function cleanLines(raw: string, command?: string): string[] {
  const echo = command ? compact(command) : null;
  return splitLines(raw).filter((line) => {
    const c = compact(line);
    if (echo && c === echo) return false;
    if (c.startsWith('SEARCHING')) return false;
    if (c.startsWith('BUSINIT') && c.endsWith('OK')) return false;
    return true;
  });
}

export type ElmErrorCode =
  | 'NO DATA'
  | '?'
  | 'STOPPED'
  | 'UNABLE TO CONNECT'
  | 'CAN ERROR'
  | 'BUS ERROR'
  | 'BUS BUSY'
  | 'BUS INIT ERROR'
  | 'BUFFER FULL'
  | 'DATA ERROR'
  | 'FB ERROR'
  | 'LV RESET'
  | 'ACT ALERT'
  | 'ERROR'
  | 'NEGATIVE RESPONSE';

// Comparaison sans espaces : avec ATS0, certains clones écrivent « NODATA ».
const ERROR_PATTERNS: [RegExp, ElmErrorCode][] = [
  [/^NODATA$/, 'NO DATA'],
  [/^\?$/, '?'],
  [/^STOPPED$/, 'STOPPED'],
  [/^UNABLETOCONNECT$/, 'UNABLE TO CONNECT'],
  [/^CANERROR$/, 'CAN ERROR'],
  [/^BUSERROR$/, 'BUS ERROR'],
  [/^BUSBUSY$/, 'BUS BUSY'],
  [/^BUSINIT.*ERROR$/, 'BUS INIT ERROR'],
  [/^BUFFERFULL$/, 'BUFFER FULL'],
  [/^(<)?DATAERROR$/, 'DATA ERROR'],
  [/^FBERROR$/, 'FB ERROR'],
  [/^LVRESET$/, 'LV RESET'],
  [/^ACTALERT$/, 'ACT ALERT'],
  [/^ERR\d*$|^ERROR$/, 'ERROR'],
];

/**
 * Détecte une erreur ELM327 dans des lignes nettoyées.
 * Une réponse qui contient au moins une ligne de données valide n'est pas une erreur
 * (ex. multi-ECU où un seul calculateur répond `NO DATA`).
 */
export function detectError(lines: readonly string[]): ElmErrorCode | null {
  if (lines.length === 0) return 'NO DATA';
  let firstError: ElmErrorCode | null = null;
  let hasData = false;
  for (const line of lines) {
    const c = compact(line);
    const match = ERROR_PATTERNS.find(([re]) => re.test(c));
    if (match) {
      firstError ??= match[1];
      continue;
    }
    // Réponse négative OBD : 7F <service> <code>
    if (/^7F[0-9A-F]{4}$/.test(c)) {
      firstError ??= 'NEGATIVE RESPONSE';
      continue;
    }
    hasData = true;
  }
  return hasData ? null : firstError;
}

/**
 * Convertit une ligne hexadécimale (avec ou sans espaces) en octets.
 * Renvoie null si la ligne n'est pas de l'hexa pur de longueur paire.
 */
export function parseHexBytes(line: string): number[] | null {
  const c = compact(line);
  if (c.length === 0 || c.length % 2 !== 0 || !/^[0-9A-F]+$/.test(c)) return null;
  const out: number[] = [];
  for (let i = 0; i < c.length; i += 2) out.push(parseInt(c.slice(i, i + 2), 16));
  return out;
}

/**
 * Extrait les octets de données d'une réponse mode 01 pour un PID donné.
 * Renvoie un tableau par ECU ayant répondu (ex. moteur 7E8 + boîte 7E9),
 * dans l'ordre de réception ; vide si aucune ligne ne correspond.
 */
export function parseMode01(lines: readonly string[], pid: number): number[][] {
  const out: number[][] = [];
  for (const line of lines) {
    const bytes = parseHexBytes(line);
    if (!bytes || bytes.length < 3) continue;
    if (bytes[0] === 0x41 && bytes[1] === pid) out.push(bytes.slice(2));
  }
  return out;
}

/**
 * Décode un bitmask de PIDs supportés (réponse à 0100, 0120, 0140…).
 * Le bit de poids fort du premier octet correspond au PID base+1.
 */
export function parseSupportedBitmask(base: number, data: readonly number[]): number[] {
  const pids: number[] = [];
  for (let byte = 0; byte < 4; byte++) {
    const v = data[byte] ?? 0;
    for (let bit = 0; bit < 8; bit++) {
      if (v & (0x80 >> bit)) pids.push(base + byte * 8 + bit + 1);
    }
  }
  return pids;
}

/** Union des PIDs supportés annoncés par tous les ECU pour une plage donnée. */
export function parseSupportedResponse(lines: readonly string[], base: number): number[] {
  const set = new Set<number>();
  for (const data of parseMode01(lines, base)) {
    for (const p of parseSupportedBitmask(base, data)) set.add(p);
  }
  return [...set].sort((a, b) => a - b);
}

/**
 * Extrait le VIN d'une réponse 0902. Gère :
 * - CAN (ISO 15765) multi-trames : ligne de longueur `014` puis `0: 49 02 01 ...`, `1: ...`
 * - protocoles anciens (ISO 9141/KWP) : plusieurs lignes `49 02 0N xx xx xx xx`
 */
export function parseVin(lines: readonly string[]): string | null {
  const frames: number[][] = [];
  for (const raw of lines) {
    const c = compact(raw);
    if (/^[0-9A-F]{1,3}$/.test(c)) continue; // ligne de longueur ISO-TP (ex. "014")
    const body = c.replace(/^[0-9A-F]:/, ''); // index de trame ISO-TP "0:", "1:"...
    const bytes = parseHexBytes(body);
    if (bytes) frames.push(bytes);
  }
  if (frames.length === 0) return null;

  let data: number[];
  const legacy = frames.length > 1 && frames.every((f) => f[0] === 0x49 && f[1] === 0x02);
  if (legacy) {
    data = frames.flatMap((f) => f.slice(3));
  } else {
    const all = frames.flat();
    const idx = all.findIndex((b, i) => b === 0x49 && all[i + 1] === 0x02);
    if (idx < 0) return null;
    data = all.slice(idx + 3); // 49 02 <nb d'items>
  }
  const vin = String.fromCharCode(...data.filter((b) => b >= 0x30 && b <= 0x5a && b !== 0x40))
    .replace(/[^A-Z0-9]/g, '');
  if (vin.length < 11) return null;
  return vin.length > 17 ? vin.slice(-17) : vin;
}

/** Version de l'interface depuis la réponse à ATZ / ATI (ex. "ELM327 v1.5"). */
export function parseElmVersion(lines: readonly string[]): string | null {
  for (const l of lines) {
    const m = /ELM327\s*v?([\d.]+\w*)/i.exec(l);
    if (m) return `ELM327 v${m[1]}`;
  }
  return null;
}

/** Tension lue par ATRV (ex. "12.6V", "14.1 V"). */
export function parseVoltage(lines: readonly string[]): number | null {
  for (const l of lines) {
    const m = /(\d{1,2}(?:[.,]\d+)?)\s*V/i.exec(l);
    if (m) return parseFloat(m[1].replace(',', '.'));
  }
  return null;
}
