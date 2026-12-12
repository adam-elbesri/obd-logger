/**
 * Définition des PIDs OBD-II mode 01 suivis par l'application.
 * Les formules suivent SAE J1979 : A, B = premiers octets de données après « 41 <pid> ».
 */

export type Priority = 'high' | 'low';

export interface PidDef {
  /** Numéro du PID en mode 01 (ex. 0x0c). */
  pid: number;
  /** Commande ELM327 complète (ex. "010C"). */
  code: string;
  /** Clé courte en anglais (colonnes d'export, code). */
  key: string;
  /** Libellé français (UI). */
  name: string;
  unit: string;
  /** Nombre d'octets de données attendus. */
  bytes: number;
  decode(d: readonly number[]): number;
  priority: Priority;
  /** Intervalle minimum de polling pour la priorité basse (ms). */
  intervalMs: number;
  decimals: number;
  /**
   * Réglage de polling sur un lien lent (K-line ISO 9141 / KWP, J1850 : ~4 requêtes/s).
   * Seuls régime et vitesse y restent en haute priorité ; le reste passe en lent.
   */
  slowLink?: { priority: Priority; intervalMs: number };
}

const pct = (a: number) => (a * 100) / 255;
const word = (d: readonly number[]) => d[0] * 256 + d[1];

/** Pseudo-PID (hors mode 01) : tension batterie mesurée par l'ELM327 lui-même (ATRV, broche 16). */
export const PSEUDO_BATTERY = 0x100;

/**
 * Événements saisis par l'utilisateur (jamais interrogés) : enregistrés comme des
 * échantillons pour suivre l'export et les graphiques.
 */
export const EVENT_ODOR = 0x200;
export const EVENT_RECIRC = 0x201;
/** Test « pousser le moteur » : 1 moteur poussé, 0 relâché. */
export const EVENT_PUSH = 0x202;
/** Test de charge électrique : 1 consommateurs allumés (phares, ventilation, dégivrage), 0 coupés. */
export const EVENT_ELEC_LOAD = 0x203;

/** État du système carburant (PID 03, octet A, banc 1). */
export const FUEL_SYS_LABEL: Record<number, string> = {
  0: 'moteur coupé',
  1: 'boucle ouverte (moteur froid)',
  2: 'boucle fermée',
  4: 'boucle ouverte (charge / décélération)',
  8: 'boucle ouverte (défaut)',
  16: 'boucle fermée (défaut sonde)',
};
/** Boucle fermée : régulation par la sonde amont. */
export const isClosedLoop = (v: number) => (v & 0x12) !== 0;

const trim = (d: readonly number[]) => ((d[0] - 128) * 100) / 128;

export const PIDS: readonly PidDef[] = [
  { pid: 0x01, code: '0101', key: 'dtc_count', name: 'Codes défaut mémorisés', unit: '', bytes: 4,
    decode: (d) => d[0] & 0x7f, priority: 'low', intervalMs: 30000, decimals: 0,
    slowLink: { priority: 'low', intervalMs: 60000 } },
  { pid: 0x03, code: '0103', key: 'fuel_system', name: 'Système carburant (1 boucle ouverte froid, 2 boucle fermée, 4 BO charge)', unit: '', bytes: 1,
    decode: (d) => d[0], priority: 'low', intervalMs: 5000, decimals: 0,
    slowLink: { priority: 'low', intervalMs: 15000 } },
  { pid: 0x04, code: '0104', key: 'engine_load', name: 'Charge moteur', unit: '%', bytes: 1,
    decode: (d) => pct(d[0]), priority: 'high', intervalMs: 0, decimals: 0,
    slowLink: { priority: 'low', intervalMs: 3000 } },
  { pid: 0x05, code: '0105', key: 'coolant_temp', name: 'Liquide de refroidissement', unit: '°C', bytes: 1,
    decode: (d) => d[0] - 40, priority: 'low', intervalMs: 5000, decimals: 0,
    slowLink: { priority: 'low', intervalMs: 10000 } },
  { pid: 0x06, code: '0106', key: 'stft_b1', name: 'Correction carburant court terme', unit: '%', bytes: 1,
    decode: trim, priority: 'low', intervalMs: 2000, decimals: 1,
    slowLink: { priority: 'low', intervalMs: 10000 } },
  { pid: 0x07, code: '0107', key: 'ltft_b1', name: 'Correction carburant long terme', unit: '%', bytes: 1,
    decode: trim, priority: 'low', intervalMs: 10000, decimals: 1,
    slowLink: { priority: 'low', intervalMs: 30000 } },
  { pid: 0x0b, code: '010B', key: 'intake_pressure', name: 'Pression admission', unit: 'kPa', bytes: 1,
    decode: (d) => d[0], priority: 'high', intervalMs: 0, decimals: 0,
    slowLink: { priority: 'low', intervalMs: 1500 } },
  { pid: 0x0c, code: '010C', key: 'rpm', name: 'Régime', unit: 'tr/min', bytes: 2,
    decode: (d) => word(d) / 4, priority: 'high', intervalMs: 0, decimals: 0 },
  { pid: 0x0d, code: '010D', key: 'speed', name: 'Vitesse', unit: 'km/h', bytes: 1,
    decode: (d) => d[0], priority: 'high', intervalMs: 0, decimals: 0 },
  { pid: 0x0e, code: '010E', key: 'timing_advance', name: 'Avance à l’allumage', unit: '°', bytes: 1,
    decode: (d) => d[0] / 2 - 64, priority: 'low', intervalMs: 2000, decimals: 1,
    slowLink: { priority: 'low', intervalMs: 10000 } },
  { pid: 0x0f, code: '010F', key: 'intake_temp', name: 'Température air admission', unit: '°C', bytes: 1,
    decode: (d) => d[0] - 40, priority: 'low', intervalMs: 5000, decimals: 0,
    slowLink: { priority: 'low', intervalMs: 10000 } },
  { pid: 0x10, code: '0110', key: 'maf', name: 'Débit d’air (MAF)', unit: 'g/s', bytes: 2,
    decode: (d) => word(d) / 100, priority: 'high', intervalMs: 0, decimals: 2,
    slowLink: { priority: 'low', intervalMs: 1000 } },
  { pid: 0x11, code: '0111', key: 'throttle', name: 'Position papillon', unit: '%', bytes: 1,
    decode: (d) => pct(d[0]), priority: 'high', intervalMs: 0, decimals: 0,
    slowLink: { priority: 'low', intervalMs: 2000 } },
  // Sondes lambda (banc 1) : on garde la tension (A/200 V) ; B = correction associée, ignorée.
  { pid: 0x14, code: '0114', key: 'o2_b1s1', name: 'Sonde lambda amont', unit: 'V', bytes: 2,
    decode: (d) => d[0] / 200, priority: 'low', intervalMs: 2000, decimals: 2,
    slowLink: { priority: 'low', intervalMs: 10000 } },
  { pid: 0x15, code: '0115', key: 'o2_b1s2', name: 'Sonde lambda aval', unit: 'V', bytes: 2,
    decode: (d) => d[0] / 200, priority: 'low', intervalMs: 5000, decimals: 2,
    slowLink: { priority: 'low', intervalMs: 20000 } },
  { pid: 0x2f, code: '012F', key: 'fuel_level', name: 'Niveau carburant', unit: '%', bytes: 1,
    decode: (d) => pct(d[0]), priority: 'low', intervalMs: 10000, decimals: 0 },
  { pid: 0x42, code: '0142', key: 'module_voltage', name: 'Tension module', unit: 'V', bytes: 2,
    decode: (d) => word(d) / 1000, priority: 'low', intervalMs: 5000, decimals: 2 },
  { pid: 0x46, code: '0146', key: 'ambient_temp', name: 'Température ambiante', unit: '°C', bytes: 1,
    decode: (d) => d[0] - 40, priority: 'low', intervalMs: 10000, decimals: 0 },
  { pid: PSEUDO_BATTERY, code: 'ATRV', key: 'battery_voltage', name: 'Tension batterie (ELM)', unit: 'V', bytes: 0,
    decode: () => NaN, priority: 'low', intervalMs: 5000, decimals: 1,
    slowLink: { priority: 'low', intervalMs: 10000 } },
  { pid: EVENT_ODOR, code: 'EVT_ODOR', key: 'odor_report', name: 'Odeur d’essence (0 aucune, 1 légère, 2 forte)', unit: '', bytes: 0,
    decode: () => NaN, priority: 'low', intervalMs: Number.MAX_SAFE_INTEGER, decimals: 0 },
  { pid: EVENT_RECIRC, code: 'EVT_RECIRC', key: 'air_recirculation', name: 'Recyclage d’air (0 non, 1 oui)', unit: '', bytes: 0,
    decode: () => NaN, priority: 'low', intervalMs: Number.MAX_SAFE_INTEGER, decimals: 0 },
  { pid: EVENT_PUSH, code: 'EVT_PUSH', key: 'engine_pushed', name: 'Moteur poussé (0 relâché, 1 poussé)', unit: '', bytes: 0,
    decode: () => NaN, priority: 'low', intervalMs: Number.MAX_SAFE_INTEGER, decimals: 0 },
  { pid: EVENT_ELEC_LOAD, code: 'EVT_LOAD', key: 'electrical_load', name: 'Consommateurs électriques (0 coupés, 1 allumés)', unit: '', bytes: 0,
    decode: () => NaN, priority: 'low', intervalMs: Number.MAX_SAFE_INTEGER, decimals: 0 },
];

/** PIDs toujours disponibles (lus par l'ELM, pas par le calculateur). */
export const PSEUDO_PIDS: readonly number[] = [PSEUDO_BATTERY];

/** Définition effective selon la vitesse du lien. */
export function effectiveDef(def: PidDef, slowLink: boolean): PidDef {
  return slowLink && def.slowLink ? { ...def, ...def.slowLink } : def;
}

/** Protocoles lents (numéro ATDPN) : J1850, ISO 9141-2, KWP2000. */
export function isSlowProtocol(dpn: string | null): boolean {
  return !!dpn && /^A?[1-5]$/i.test(dpn.trim());
}

export const PID_BY_NUM: ReadonlyMap<number, PidDef> = new Map(PIDS.map((p) => [p.pid, p]));

export const PID = {
  ODOR: EVENT_ODOR, RECIRC: EVENT_RECIRC, PUSH: EVENT_PUSH, ELEC_LOAD: EVENT_ELEC_LOAD, DTC: 0x01, FUEL_SYS: 0x03, STFT: 0x06, LTFT: 0x07, ADVANCE: 0x0e, O2_S1: 0x14, O2_S2: 0x15, BATTERY: PSEUDO_BATTERY,
  LOAD: 0x04, COOLANT: 0x05, MAP: 0x0b, RPM: 0x0c, SPEED: 0x0d, IAT: 0x0f,
  MAF: 0x10, THROTTLE: 0x11, FUEL: 0x2f, VOLTAGE: 0x42, AMBIENT: 0x46,
} as const;

/** Décode les octets de données d'un PID ; null si PID inconnu ou trop peu d'octets. */
export function decodePid(pid: number, data: readonly number[]): number | null {
  const def = PID_BY_NUM.get(pid);
  if (!def || pid === PSEUDO_BATTERY || data.length < Math.max(1, def.bytes)) return null;
  return def.decode(data);
}

// --- Consommation estimée --------------------------------------------------

/** Rapport air/carburant stœchiométrique de l'essence. */
export const AFR_GASOLINE = 14.7;
/** Masse volumique de l'essence (g/L). */
export const GASOLINE_DENSITY_G_PER_L = 745;
/** En dessous de cette vitesse, la conso en L/100 km n'a pas de sens : on affiche des L/h. */
export const MIN_SPEED_FOR_L100 = 5;

/** Profil moteur pour l'estimation sans MAF. */
export interface VehicleProfile {
  /** Cylindrée (L). */
  displacementL: number;
  /** Rendement volumétrique moyen (0,75–0,9 pour un atmosphérique). */
  volumetricEfficiency: number;
}

/** Peugeot 107 essence 2010 : Toyota 1KR-FE, 998 cm³. */
export const DEFAULT_VEHICLE: VehicleProfile = { displacementL: 0.998, volumetricEfficiency: 0.85 };

const R_AIR = 287.05; // J/(kg·K)

/**
 * Débit d'air estimé (g/s) par la méthode « speed-density », pour les moteurs sans MAF :
 * masse d'air admise = ρ(MAP, IAT) × cylindrée × rendement volumétrique, un remplissage
 * tous les 2 tours (4 temps). ρ en kg/m³ = g/L.
 */
export function speedDensityMaf(rpm: number, mapKpa: number, iatC: number, v: VehicleProfile): number {
  const density = (mapKpa * 1000) / (R_AIR * (iatC + 273.15));
  return (rpm / 120) * v.displacementL * v.volumetricEfficiency * density;
}

export interface EngineSnapshot {
  maf?: number;
  rpm?: number;
  map?: number;
  iat?: number;
}

/**
 * Meilleur débit d'air disponible : MAF mesuré si présent, sinon speed-density
 * (régime + MAP ; IAT à 25 °C par défaut). null si insuffisant.
 */
export function estimateMaf(e: EngineSnapshot, v: VehicleProfile): { maf: number; method: 'maf' | 'speed-density' } | null {
  if (e.maf !== undefined) return { maf: e.maf, method: 'maf' };
  if (e.rpm === undefined || e.map === undefined) return null;
  return { maf: speedDensityMaf(e.rpm, e.map, e.iat ?? 25, v), method: 'speed-density' };
}

/** Débit de carburant estimé (L/h) à partir du MAF (g/s), en supposant un mélange stœchiométrique. */
export function fuelRateLph(mafGs: number): number {
  return (mafGs * 3600) / (AFR_GASOLINE * GASOLINE_DENSITY_G_PER_L);
}

/**
 * Consommation instantanée estimée (L/100 km). ESTIMATION : suppose de l'essence à λ=1 ;
 * fausse en coupure d'injection (décélération) ou en mélange riche (pleine charge).
 * Renvoie null si la vitesse est trop faible.
 */
export function instantL100(mafGs: number, speedKmh: number): number | null {
  if (speedKmh < MIN_SPEED_FOR_L100) return null;
  return (fuelRateLph(mafGs) * 100) / speedKmh;
}
