import { cumulativeDistances, itemAt, type Route } from "@openmapx/core";
import type { EvVehicleSpec } from "./types";

/** Potential-energy per metre of climb, Wh, per tonne (g=9.81, 1 kWh=3.6e6 J). */
const GRAVITY_WH_PER_M_PER_TONNE = (9.81 * 1000) / 3600; // ≈ 2.725
const REGEN_FACTOR = 0.6;
const NO_ELEVATION_FACTOR = 1.1; // uplift for the climbs of a route whose elevation is not known

/** Outside temperature a plan assumes when the driver states none; consumption is lowest around it. */
export const DEFAULT_AMBIENT_TEMP_C = 20;

export interface ConsumptionOpts {
  ambientTempC: number;
}

/** U-shaped derate: ~1.0 near 20°C, steep in cold (heating + battery), mild in heat (A/C). */
export function tempDerate(tempC: number): number {
  const d = tempC - 20;
  return 1 + (d < 0 ? 0.012 * -d : 0.004 * d); // e.g. -10°C → 1.36, 40°C → 1.08
}

function haversineKm(a: [number, number], b: [number, number]): number {
  const R = 6371;
  const dLat = ((b[1] - a[1]) * Math.PI) / 180;
  const dLon = ((b[0] - a[0]) * Math.PI) / 180;
  const lat1 = (a[1] * Math.PI) / 180;
  const lat2 = (b[1] * Math.PI) / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function hasElevationSamples(
  route: Route,
): route is Route & Required<Pick<Route, "elevation" | "elevationInterval">> {
  return !!route.elevationInterval && (route.elevation?.length ?? 0) >= 2;
}

/**
 * Energy over a route. When `route.elevation[]` is present, integrate along its
 * 30 m samples (climb costs PE, descent recovers REGEN_FACTOR of it). When
 * absent, use distance * baseWhPerKm and apply `NO_ELEVATION_FACTOR` as a
 * safety uplift. Returns total and a cumulative array aligned to the sample axis
 * used (elevation samples, else geometry vertices).
 *
 * Deliberate Phase-1 simplification (diverges from spec D3): the per-road
 * `speedFactor(stepSpeedKph)` term is NOT implemented: `baseWhPerKm` is
 * treated as speed-independent. Highway vs. city aero drag is folded into the
 * per-vehicle constant. The spec's speed term is a Phase-2 refinement; the
 * function signature leaves room (`ConsumptionOpts`) to add it without changing
 * callers. This is called out in the spec's §9 Phase-2 list.
 */
export function routeEnergyKwh(
  route: Route,
  vehicle: EvVehicleSpec,
  opts: ConsumptionOpts,
): { totalKwh: number; cumulativeKwh: number[] } {
  const temp = tempDerate(opts.ambientTempC);
  const cumulative: number[] = [0];
  let total = 0;

  if (hasElevationSamples(route)) {
    const segKm = route.elevationInterval / 1000;
    let previousEle: number | undefined;
    for (const ele of route.elevation) {
      const fromEle = previousEle;
      previousEle = ele;
      if (fromEle === undefined) continue;
      const flatWh = segKm * vehicle.baseWhPerKm;
      const dEle = ele - fromEle;
      const gravWh =
        dEle >= 0
          ? dEle * GRAVITY_WH_PER_M_PER_TONNE * vehicle.massTonnes
          : REGEN_FACTOR * dEle * GRAVITY_WH_PER_M_PER_TONNE * vehicle.massTonnes;
      const segWh = Math.max(0, flatWh + gravWh) * temp;
      total += segWh;
      cumulative.push(total / 1000);
    }
    return { totalKwh: total / 1000, cumulativeKwh: cumulative };
  }

  let previous: (typeof route.geometry)[number] | undefined;
  for (const point of route.geometry) {
    if (previous) {
      const km = haversineKm(previous, point);
      total += km * vehicle.baseWhPerKm * temp * NO_ELEVATION_FACTOR;
      cumulative.push(total / 1000);
    }
    previous = point;
  }
  return { totalKwh: total / 1000, cumulativeKwh: cumulative };
}

/** The value at `x` on the line through points with rising `xs`, held at both ends. */
function valueAt(xs: readonly number[], ys: readonly number[], x: number): number {
  let from = 0;
  let to = xs.length - 1;
  while (to - from > 1) {
    const middle = (from + to) >> 1;
    if (itemAt(xs, middle, "curve point") <= x) from = middle;
    else to = middle;
  }
  const [x0, x1] = [itemAt(xs, from, "curve point"), itemAt(xs, to, "curve point")];
  const [y0, y1] = [itemAt(ys, from, "curve point"), itemAt(ys, to, "curve point")];
  if (x >= x1) return y1;
  return x <= x0 ? y0 : y0 + ((x - x0) / (x1 - x0)) * (y1 - y0);
}

/** What the drive along a route uses, by distance from its start. */
export interface EnergyAlong {
  lengthM: number;
  /** The kWh used by a distance along the route. */
  usedAt(meters: number): number;
  /** The farthest distance along the route that takes no more than these kWh. */
  distanceFor(kwh: number): number;
}

/**
 * Computes both cumulative route energy and cumulative vertex distances in a
 * single pass over `route.geometry` when elevation samples are absent.
 */
export function energyAlongWithDistances(
  route: Route,
  vehicle: EvVehicleSpec,
  opts: ConsumptionOpts,
): { energy: EnergyAlong; vertexM: number[] } {
  let cumulativeKwh: number[];
  let vertexM: number[];
  let sampleM: number[];

  if (hasElevationSamples(route)) {
    cumulativeKwh = routeEnergyKwh(route, vehicle, opts).cumulativeKwh;
    vertexM = cumulativeDistances(route.geometry);
    const lengthM = vertexM.at(-1) ?? 0;
    sampleM = cumulativeKwh.map((_, i) => (i / (cumulativeKwh.length - 1)) * lengthM);
  } else {
    const temp = tempDerate(opts.ambientTempC);
    const geometry = route.geometry;
    vertexM = [0];
    cumulativeKwh = [0];
    let totalM = 0;
    let totalWh = 0;
    for (let i = 1; i < geometry.length; i += 1) {
      const a = geometry[i - 1];
      const b = geometry[i];
      if (!a || !b) continue;
      const dLat = ((b[1] - a[1]) * Math.PI) / 180;
      const dLon = ((b[0] - a[0]) * Math.PI) / 180;
      const lat1 = (a[1] * Math.PI) / 180;
      const lat2 = (b[1] * Math.PI) / 180;
      const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
      const halfAngle = Math.asin(Math.sqrt(h));
      totalM += 2 * 6_371_000 * halfAngle;
      vertexM.push(totalM);
      const km = 2 * 6371 * halfAngle;
      totalWh += km * vehicle.baseWhPerKm * temp * NO_ELEVATION_FACTOR;
      cumulativeKwh.push(totalWh / 1000);
    }
    sampleM = vertexM;
  }

  const lengthM = vertexM.at(-1) ?? 0;
  return {
    vertexM,
    energy: {
      lengthM,
      usedAt: (meters) => valueAt(sampleM, cumulativeKwh, meters),
      distanceFor: (kwh) => valueAt(cumulativeKwh, sampleM, kwh),
    },
  };
}

export function energyAlong(
  route: Route,
  vehicle: EvVehicleSpec,
  opts: ConsumptionOpts,
): EnergyAlong {
  return energyAlongWithDistances(route, vehicle, opts).energy;
}
