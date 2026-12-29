import { cumulativeDistances, type EvVehicleSpec, type LngLat } from "@openmapx/core";
import { describe, expect, it } from "vitest";
import { energyAlongWithDistances, routeEnergyKwh, tempDerate } from "./consumption.js";

const vehicle: EvVehicleSpec = {
  batteryKwh: 75,
  baseWhPerKm: 160,
  massTonnes: 2,
  maxDcKw: 150,
  maxAcKw: 11,
  vehicleTaperSocPct: 80,
  connectors: ["ccs2"],
};

// 100 km flat route, no elevation: 100 * 160 Wh = 16 kWh at 20°C.
function flatRoute(km: number) {
  const geometry: LngLat[] = [
    [0, 0],
    [km / 111, 0],
  ];
  return {
    distance: km * 1000,
    duration: km * 40,
    geometry,
    legs: [],
    steps: [],
    mode: "driving" as const,
  };
}

describe("routeEnergyKwh", () => {
  it("computes flat consumption from baseWhPerKm", () => {
    const flat = { ...flatRoute(100), elevation: [0, 0], elevationInterval: 100_000 };
    const { totalKwh } = routeEnergyKwh(flat, vehicle, { ambientTempC: 20 });
    expect(totalKwh).toBeCloseTo(16, 1);
  });

  it("adds climb energy and applies regen on descent", () => {
    const climb = { ...flatRoute(10), elevation: [0, 500], elevationInterval: 10_000 };
    const descend = { ...flatRoute(10), elevation: [500, 0], elevationInterval: 10_000 };
    const up = routeEnergyKwh(climb, vehicle, { ambientTempC: 20 }).totalKwh;
    const down = routeEnergyKwh(descend, vehicle, { ambientTempC: 20 }).totalKwh;
    expect(up).toBeGreaterThan(down);
  });

  it.each([
    ["no elevation", {}],
    ["elevation without its interval", { elevation: [0, 0] }],
    ["a single elevation", { elevation: [0], elevationInterval: 100_000 }],
  ])("allows for the climbs of a route with %s", (_, elevation) => {
    const route = { ...flatRoute(100), ...elevation };
    const { totalKwh } = routeEnergyKwh(route, vehicle, { ambientTempC: 20 });
    expect(totalKwh).toBeCloseTo(17.6, 1); // 16 * 1.1
  });

  it("tempDerate is ~1 at 20C and >1 in the cold", () => {
    expect(tempDerate(20)).toBeCloseTo(1, 2);
    expect(tempDerate(-10)).toBeGreaterThan(1.2);
  });

  it("energyAlongWithDistances matches separate cumulativeDistances and routeEnergyKwh exactly", () => {
    const geometry: LngLat[] = Array.from({ length: 25 }, (_, i) => [
      10 + i * 0.12,
      48 + Math.sin(i * 0.4) * 0.05,
    ]);
    const noEle = {
      distance: 250_000,
      duration: 9_000,
      geometry,
      legs: [],
      steps: [],
      mode: "driving" as const,
    };
    const withEle = {
      ...noEle,
      elevation: Array.from({ length: 25 }, (_, i) => 200 + Math.sin(i * 0.5) * 120),
      elevationInterval: 10_000,
    };
    for (const route of [noEle, withEle]) {
      const refM = cumulativeDistances(route.geometry);
      const refEnergy = routeEnergyKwh(route, vehicle, { ambientTempC: 5 });
      const { energy, vertexM } = energyAlongWithDistances(route, vehicle, { ambientTempC: 5 });
      expect(vertexM).toEqual(refM);
      expect(energy.lengthM).toBe(refM.at(-1));
      expect(energy.usedAt(energy.lengthM)).toBe(refEnergy.totalKwh);
      expect(energy.usedAt(0)).toBe(0);
      expect(energy.distanceFor(refEnergy.totalKwh)).toBeCloseTo(energy.lengthM, 6);
    }
  });
});
