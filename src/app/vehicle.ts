import { DEFAULT_VEHICLE, type VehicleProfile } from '../elm327/pids';
import { Emitter } from '../util/emitter';

const KEY = 'obd.vehicle';

/** Profil moteur (cylindrée, rendement volumétrique) conservé dans localStorage. */
export function loadVehicle(): VehicleProfile {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const v = JSON.parse(raw) as Partial<VehicleProfile>;
      if (typeof v.displacementL === 'number' && typeof v.volumetricEfficiency === 'number') {
        return { displacementL: v.displacementL, volumetricEfficiency: v.volumetricEfficiency };
      }
    }
  } catch { /* valeur corrompue : défaut */ }
  return { ...DEFAULT_VEHICLE };
}

export const vehicleChanged = new Emitter<VehicleProfile>();

export function saveVehicle(v: VehicleProfile): void {
  localStorage.setItem(KEY, JSON.stringify(v));
  vehicleChanged.emit(v);
}
