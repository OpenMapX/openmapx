import { describe, expect, it } from "vitest";
import { type ChargeInput, chargeSecondsFor, unitFullChargeSeconds } from "./charging.js";

const base = { batteryKwh: 75, chargerPowerKw: 150, vehicleMaxKw: 150, taperSocPct: 80 };

function referenceChargeSeconds(input: ChargeInput): number {
  const peakKw = Math.min(input.chargerPowerKw, input.vehicleMaxKw);
  if (peakKw <= 0 || input.toSocKwh <= input.fromSocKwh) return 0;
  const taperFrac = input.taperSocPct / 100;
  const stepKwh = (input.toSocKwh - input.fromSocKwh) / 200;
  let seconds = 0;
  for (let step = 0; step < 200; step++) {
    const midFrac = (input.fromSocKwh + (step + 0.5) * stepKwh) / input.batteryKwh;
    const power =
      midFrac <= taperFrac
        ? peakKw
        : peakKw * (1 - 0.85 * ((midFrac - taperFrac) / (1 - taperFrac)));
    seconds += (stepKwh / power) * 3600;
  }
  return seconds;
}

describe("chargeSecondsFor", () => {
  it("charges below taper at constant effective power", () => {
    // 0 -> 37.5 kWh (0->50%) at min(150,150)=150kW => 0.25h = 900s
    const s = chargeSecondsFor({ ...base, fromSocKwh: 0, toSocKwh: 37.5 });
    expect(s).toBeCloseTo(900, -1);
  });
  it("is capped by the slower of charger and vehicle acceptance", () => {
    const slow = chargeSecondsFor({ ...base, chargerPowerKw: 50, fromSocKwh: 0, toSocKwh: 25 });
    expect(slow).toBeCloseTo(1800, -1); // 25kWh / 50kW = 0.5h
  });
  it("charging into the taper region takes disproportionately longer", () => {
    const belowTaper = chargeSecondsFor({ ...base, fromSocKwh: 0, toSocKwh: 15 }); // 20%
    const aboveTaper = chargeSecondsFor({ ...base, fromSocKwh: 60, toSocKwh: 75 }); // 80->100%
    expect(aboveTaper).toBeGreaterThan(belowTaper * 2);
  });
  it("finishes for a battery too small to divide into steps", () => {
    const seconds = chargeSecondsFor({
      ...base,
      batteryKwh: 1e-322,
      fromSocKwh: 0,
      toSocKwh: 1e-322,
    });
    expect(seconds).toBeLessThan(1);
  });
  it("matches the reference integration bit-for-bit across taper boundaries and edge inputs", () => {
    const cases: ChargeInput[] = [
      {
        batteryKwh: 75,
        chargerPowerKw: 150,
        vehicleMaxKw: 150,
        taperSocPct: 80,
        fromSocKwh: 0,
        toSocKwh: 60,
      },
      {
        batteryKwh: 75,
        chargerPowerKw: 150,
        vehicleMaxKw: 120,
        taperSocPct: 80,
        fromSocKwh: 12.3,
        toSocKwh: 59.9999,
      },
      {
        batteryKwh: 75,
        chargerPowerKw: 50,
        vehicleMaxKw: 150,
        taperSocPct: 70,
        fromSocKwh: 10,
        toSocKwh: 75,
      },
      {
        batteryKwh: 60,
        chargerPowerKw: 11,
        vehicleMaxKw: 11,
        taperSocPct: 85,
        fromSocKwh: 51,
        toSocKwh: 60,
      },
      {
        batteryKwh: 100,
        chargerPowerKw: 350,
        vehicleMaxKw: 250,
        taperSocPct: 60,
        fromSocKwh: 0,
        toSocKwh: 100,
      },
      {
        batteryKwh: 77,
        chargerPowerKw: 1e-300,
        vehicleMaxKw: 175,
        taperSocPct: 80,
        fromSocKwh: 0,
        toSocKwh: 77,
      },
      {
        batteryKwh: 1e-322,
        chargerPowerKw: 150,
        vehicleMaxKw: 150,
        taperSocPct: 80,
        fromSocKwh: 0,
        toSocKwh: 1e-322,
      },
      {
        batteryKwh: 75,
        chargerPowerKw: 0,
        vehicleMaxKw: 150,
        taperSocPct: 80,
        fromSocKwh: 0,
        toSocKwh: 50,
      },
      {
        batteryKwh: 75,
        chargerPowerKw: 150,
        vehicleMaxKw: 150,
        taperSocPct: 80,
        fromSocKwh: 40,
        toSocKwh: 40,
      },
    ];
    for (const input of cases) {
      expect(chargeSecondsFor(input)).toBe(referenceChargeSeconds(input));
    }
  });
  it("computes cached unitFullChargeSeconds identically to 1 kW full charge", () => {
    for (const [batteryKwh, taperSocPct] of [
      [60, 80],
      [77, 75],
      [100, 60],
      [1e-322, 80],
    ] as const) {
      const expected = referenceChargeSeconds({
        fromSocKwh: 0,
        toSocKwh: batteryKwh,
        batteryKwh,
        chargerPowerKw: 1,
        vehicleMaxKw: 1,
        taperSocPct,
      });
      expect(unitFullChargeSeconds(batteryKwh, taperSocPct)).toBe(expected);
      expect(unitFullChargeSeconds(batteryKwh, taperSocPct)).toBe(expected);
    }
  });
});
