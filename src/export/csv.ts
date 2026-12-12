import type { Sample } from '../db/db';
import { DEFAULT_VEHICLE, PIDS, PID, type PidDef, type VehicleProfile, instantL100 } from '../elm327/pids';
import { FuelTracker } from '../recorder/stats';

export interface CsvOptions {
  /** Pas d'arrondi des horodatages (ms). */
  bucketMs?: number;
  /** Séparateur de colonnes. */
  separator?: string;
  /** Définitions des PIDs (colonnes dans cet ordre). */
  defs?: readonly PidDef[];
  /** Profil moteur pour l'estimation de conso sans MAF. */
  vehicle?: VehicleProfile;
}

const fmt = (v: number) => (Number.isInteger(v) ? String(v) : String(Math.round(v * 1000) / 1000));

/**
 * Export CSV « large » : une ligne par horodatage arrondi à `bucketMs` (100 ms par défaut),
 * une colonne par PID présent dans les données. Cellule vide si le PID n'a pas été lu
 * dans ce pas de temps (pas d'interpolation : données brutes). Si plusieurs valeurs
 * tombent dans le même pas, la dernière l'emporte.
 * Colonne finale : conso instantanée ESTIMÉE (MAF, ou speed-density sans MAF ; dernières valeurs connues).
 */
export function samplesToWideCsv(samples: readonly Sample[], opts: CsvOptions = {}): string {
  const bucketMs = opts.bucketMs ?? 100;
  const sep = opts.separator ?? ',';
  const defs = opts.defs ?? PIDS;

  const present = new Set(samples.map((s) => s.pid));
  const columns = defs.filter((d) => present.has(d.pid));
  const colIndex = new Map(columns.map((d, i) => [d.pid, i]));

  // Regroupe par pas de temps (Map conserve l'ordre d'insertion ; on trie ensuite).
  const rows = new Map<number, (number | undefined)[]>();
  const sorted = [...samples].sort((a, b) => a.t - b.t);
  const fuel = new FuelTracker(sorted, opts.vehicle ?? DEFAULT_VEHICLE);
  const withFuel = fuel.method !== null && present.has(PID.SPEED);
  const fuelByRow = new Map<number, number | null>();
  let lastSpeed: number | undefined;
  for (const s of sorted) {
    const col = colIndex.get(s.pid);
    if (col === undefined) continue;
    const key = Math.round(s.t / bucketMs) * bucketMs;
    let row = rows.get(key);
    if (!row) {
      row = new Array(columns.length);
      rows.set(key, row);
    }
    row[col] = s.value;
    fuel.update(s);
    if (s.pid === PID.SPEED) lastSpeed = s.value;
    if (withFuel && (fuel.isTrigger(s.pid) || s.pid === PID.SPEED)) {
      const maf = fuel.maf();
      fuelByRow.set(key, maf !== null && lastSpeed !== undefined ? instantL100(maf, lastSpeed) : null);
    }
  }
  const keys = [...rows.keys()].sort((a, b) => a - b);
  const t0 = keys[0] ?? 0;

  const header = ['timestamp_ms', 'datetime_utc', 'elapsed_s', ...columns.map((d) => `${d.key} [${d.unit}]`)];
  if (withFuel) header.push('fuel_l100km_estimated [L/100km]');
  const lines = [header.join(sep)];

  for (const key of keys) {
    const row = rows.get(key)!;
    const cells = [String(key), new Date(key).toISOString(), ((key - t0) / 1000).toFixed(1)];
    for (let i = 0; i < columns.length; i++) cells.push(row[i] === undefined ? '' : fmt(row[i]!));
    if (withFuel) {
      const l100 = fuelByRow.get(key);
      cells.push(l100 == null ? '' : l100.toFixed(2));
    }
    lines.push(cells.join(sep));
  }
  return lines.join('\r\n') + '\r\n';
}
