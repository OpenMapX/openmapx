export interface ChargeInput {
  fromSocKwh: number;
  toSocKwh: number;
  batteryKwh: number;
  chargerPowerKw: number;
  vehicleMaxKw: number;
  taperSocPct: number;
}

/** Effective power (kW) at a given SoC fraction: flat to taper, linear decay above. */
function powerAt(socFrac: number, peakKw: number, taperFrac: number): number {
  if (socFrac <= taperFrac) return peakKw;
  // Decay from peak at taper to ~15% peak at 100%.
  const t = (socFrac - taperFrac) / (1 - taperFrac);
  return peakKw * (1 - 0.85 * t);
}

/** Parts a session is integrated in; its length never changes the work. */
const CURVE_STEPS = 200;

/** Bounded memo for full-charge seconds at 1 kW peak power, keyed by battery and taper. */
const unitFullChargeCache = new Map<string, number>();

/**
 * Seconds to move from `fromSocKwh` to `toSocKwh`, integrating a piecewise
 * charging curve in small SoC steps. Peak power is the slower of the charger and
 * the vehicle's acceptance; above `taperSocPct` power decays linearly.
 */
export function chargeSecondsFor(input: ChargeInput): number {
  const peakKw = Math.min(input.chargerPowerKw, input.vehicleMaxKw);
  if (peakKw <= 0 || input.toSocKwh <= input.fromSocKwh) return 0;
  const taperFrac = input.taperSocPct / 100;
  const stepKwh = (input.toSocKwh - input.fromSocKwh) / CURVE_STEPS;
  if (
    input.fromSocKwh >= 0 &&
    input.batteryKwh > 0 &&
    (input.fromSocKwh + (CURVE_STEPS - 0.5) * stepKwh) / input.batteryKwh <= taperFrac
  ) {
    const stepSec = (stepKwh / peakKw) * 3600;
    let seconds = 0;
    for (let step = 0; step < CURVE_STEPS; step++) {
      seconds += stepSec;
    }
    return seconds;
  }
  let seconds = 0;
  for (let step = 0; step < CURVE_STEPS; step++) {
    const midFrac = (input.fromSocKwh + (step + 0.5) * stepKwh) / input.batteryKwh;
    seconds += (stepKwh / powerAt(midFrac, peakKw, taperFrac)) * 3600;
  }
  return seconds;
}

/**
 * Full-charge seconds at 1 kW peak power for `(batteryKwh, taperSocPct)`.
 * Full-charge duration scales inversely with `peakKw`, so threshold checks can
 * divide this cached unit factor by `peakKw` in O(1) time.
 */
export function unitFullChargeSeconds(batteryKwh: number, taperSocPct: number): number {
  const key = `${batteryKwh}:${taperSocPct}`;
  const cached = unitFullChargeCache.get(key);
  if (cached !== undefined) return cached;
  const value = chargeSecondsFor({
    fromSocKwh: 0,
    toSocKwh: batteryKwh,
    batteryKwh,
    chargerPowerKw: 1,
    vehicleMaxKw: 1,
    taperSocPct,
  });
  if (unitFullChargeCache.size >= 256) unitFullChargeCache.clear();
  unitFullChargeCache.set(key, value);
  return value;
}
