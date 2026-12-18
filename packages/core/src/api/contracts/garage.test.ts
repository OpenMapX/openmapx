import { describe, expect, it } from "vitest";
import {
  garageCreateVehicleSchema,
  garageOperations,
  garageUpdateVehicleSchema,
  garageVehicleCreatedSchema,
  garageVehicleSchema,
} from "./garage";

const at = "2026-10-23T00:00:00.000Z";
const vehicle = {
  id: "0193e4a0-0000-7000-8000-000000000501",
  name: "Car",
  kind: "car",
  powertrain: "petrol",
  isDefault: true,
  presetId: null,
  ev: null,
  fuelConsumptionLPer100Km: 6,
};
describe("garage contracts", () => {
  it("distinguishes creation receipts from persisted records and excludes owner metadata", () => {
    expect(garageVehicleCreatedSchema.safeParse(vehicle).success).toBe(true);
    expect(garageVehicleCreatedSchema.safeParse({ ...vehicle, id: "car" }).success).toBe(false);
    expect(garageVehicleSchema.safeParse(vehicle).success).toBe(false);
    expect(
      garageVehicleSchema.safeParse({ ...vehicle, createdAt: at, updatedAt: at }).success,
    ).toBe(true);
    expect(
      garageVehicleSchema.safeParse({ ...vehicle, createdAt: at, updatedAt: at, userId: "owner" })
        .success,
    ).toBe(false);
  });
  it("preserves omission in partial intent without applying creation defaults", () => {
    expect(garageUpdateVehicleSchema.parse({ name: "Renamed" })).toEqual({ name: "Renamed" });
    expect(garageUpdateVehicleSchema.parse({ isDefault: false })).toEqual({ isDefault: false });
  });
  it("rejects invalid primitives and unknown connector values before writing", () => {
    expect(
      garageCreateVehicleSchema.safeParse({
        name: "Car",
        kind: "car",
        powertrain: "petrol",
        isDefault: "yes",
      }).success,
    ).toBe(false);
    expect(
      garageCreateVehicleSchema.safeParse({
        name: "EV",
        kind: "car",
        powertrain: "electric",
        ev: { batteryKwh: 60, baseWhPerKm: 180, maxDcKw: 100, connectors: ["unsupported"] },
      }).success,
    ).toBe(false);
  });
  it("declares all four operations as session-owned", () => {
    expect(Object.keys(garageOperations)).toHaveLength(4);
    expect(Object.values(garageOperations).every((operation) => operation.auth === "session")).toBe(
      true,
    );
  });
});
