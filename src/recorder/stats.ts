import type { Sample, SessionStats } from '../db/db';
import { DEFAULT_VEHICLE, PID, estimateMaf, fuelRateLph, type EngineSnapshot, type VehicleProfile } from '../elm327/pids';

/** Au-delà de cet écart entre deux mesures (coupure), on n'intègre pas. */
export const MAX_GAP_MS = 10_000;

interface Point { t: number; value: number }

/** Intègre une série (unité/h) sur le temps par la méthode des trapèzes ; renvoie unité. */
function integrateHours(points: readonly Point[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    const dt = points[i].t - points[i - 1].t;
    if (dt <= 0 || dt > MAX_GAP_MS) continue;
    total += ((points[i].value + points[i - 1].value) / 2) * (dt / 3_600_000);
  }
  return total;
}

/** Distance (km) par intégration de la vitesse (km/h). Les points doivent être triés par t. */
export function integrateDistanceKm(speed: readonly Point[]): number {
  return integrateHours(speed);
}

export type FuelMethod = 'maf' | 'speed-density';

/**
 * Suit les dernières valeurs moteur au fil des échantillons (triés par t) et
 * fournit le débit de carburant estimé. Utilise le MAF s'il existe dans les données,
 * sinon la méthode speed-density (régime + MAP + IAT + cylindrée).
 */
export class FuelTracker {
  private snap: EngineSnapshot = {};
  readonly method: FuelMethod | null;

  constructor(samples: readonly Sample[], private readonly vehicle: VehicleProfile = DEFAULT_VEHICLE) {
    const pids = new Set(samples.map((s) => s.pid));
    this.method = pids.has(PID.MAF) ? 'maf' : pids.has(PID.RPM) && pids.has(PID.MAP) ? 'speed-density' : null;
  }

  /** Échantillon qui « déclenche » un nouveau point de conso. */
  isTrigger(pid: number): boolean {
    return this.method === 'maf' ? pid === PID.MAF : this.method === 'speed-density' && pid === PID.RPM;
  }

  update(s: Sample): void {
    if (s.pid === PID.MAF) this.snap.maf = s.value;
    else if (s.pid === PID.RPM) this.snap.rpm = s.value;
    else if (s.pid === PID.MAP) this.snap.map = s.value;
    else if (s.pid === PID.IAT) this.snap.iat = s.value;
  }

  /** Débit d'air estimé (g/s) avec les dernières valeurs connues. */
  maf(): number | null {
    if (!this.method) return null;
    const snap = this.method === 'maf' ? { maf: this.snap.maf } : { ...this.snap, maf: undefined };
    return estimateMaf(snap, this.vehicle)?.maf ?? null;
  }
}

/** Statistiques d'un trajet à partir de ses échantillons (triés par t). */
export function computeStats(
  samples: readonly Sample[],
  start: number,
  end: number,
  vehicle: VehicleProfile = DEFAULT_VEHICLE,
): SessionStats {
  const speed: Point[] = [];
  const fuel: Point[] = [];
  const tracker = new FuelTracker(samples, vehicle);
  let maxRpm = 0;
  let maxSpeed = 0;
  for (const s of samples) {
    tracker.update(s);
    if (tracker.isTrigger(s.pid)) {
      const m = tracker.maf();
      if (m !== null) fuel.push({ t: s.t, value: fuelRateLph(m) });
    }
    if (s.pid === PID.SPEED) {
      speed.push(s);
      if (s.value > maxSpeed) maxSpeed = s.value;
    } else if (s.pid === PID.RPM) {
      if (s.value > maxRpm) maxRpm = s.value;
    }
  }
  const lastT = samples.length ? samples[samples.length - 1].t : end;
  const durationMs = Math.max(0, Math.max(end, lastT) - start);
  const distanceKm = integrateDistanceKm(speed);
  const litres = fuel.length > 1 ? integrateHours(fuel) : null;
  return {
    durationMs,
    distanceKm,
    avgSpeedKmh: durationMs > 0 ? distanceKm / (durationMs / 3_600_000) : 0,
    maxSpeedKmh: maxSpeed,
    maxRpm,
    avgL100: litres !== null && distanceKm > 0.2 ? (litres * 100) / distanceKm : null,
    fuelLitres: litres,
    fuelMethod: tracker.method,
  };
}
