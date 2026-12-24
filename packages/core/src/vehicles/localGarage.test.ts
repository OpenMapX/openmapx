import { beforeEach, describe, expect, it } from "vitest";
import { configureStorage, type StorageAdapter } from "../platform/storage";
import {
  clearImportedVehicles,
  hasImportedGarageFor,
  LOCAL_PARKED_KEY,
  LOCAL_VEHICLES_KEY,
  markGarageImported,
  readLocalParked,
  readLocalVehicles,
  takeLocalGarage,
  writeLocalParked,
  writeLocalVehicles,
} from "./localGarage";

function memoryStorage(): StorageAdapter & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getString: (k) => map.get(k) ?? null,
    setString: (k, v) => void map.set(k, v),
    remove: (k) => void map.delete(k),
  };
}

const VEHICLE = {
  id: "v1",
  name: "Blue Golf",
  kind: "car" as const,
  powertrain: "petrol" as const,
  isDefault: true,
  presetId: null,
  ev: null,
  fuelConsumptionLPer100Km: 6.4,
  createdAt: "2026-09-01T10:00:00.000Z",
  updatedAt: "2026-09-01T10:00:00.000Z",
};

let storage: ReturnType<typeof memoryStorage>;

beforeEach(() => {
  storage = memoryStorage();
  configureStorage(storage);
});

describe("localGarage", () => {
  it("round-trips a vehicle", () => {
    const [saved] = writeLocalVehicles([VEHICLE]);
    expect(saved?.name).toBe("Blue Golf");
    expect(readLocalVehicles()).toEqual([saved]);
  });

  it.each([
    "{not json",
    "[]",
    JSON.stringify({ version: 2, rows: [] }),
    JSON.stringify({ version: 1, rows: [VEHICLE, { ...VEHICLE, id: undefined }] }),
    JSON.stringify({ version: 1, rows: [{ ...VEHICLE, updatedAt: undefined }] }),
  ])("preserves unreadable data (%#)", (raw) => {
    storage.map.set(LOCAL_VEHICLES_KEY, raw);
    expect(readLocalVehicles).toThrow();
    expect(() => writeLocalVehicles([])).toThrow();
    expect(storage.map.get(LOCAL_VEHICLES_KEY)).toBe(raw);
    storage.map.set(LOCAL_PARKED_KEY, raw);
    expect(readLocalParked).toThrow();
    expect(() => writeLocalParked([])).toThrow();
    expect(storage.map.get(LOCAL_PARKED_KEY)).toBe(raw);
  });

  it("keeps a vehicle the charge planner would refuse correctable", () => {
    const ev = {
      batteryKwh: 64_000,
      baseWhPerKm: 170,
      massTonnes: 2.1,
      maxDcKw: 150,
      maxAcKw: 11,
      vehicleTaperSocPct: 80,
      connectors: ["ccs2" as const],
    };
    const typo = {
      ...VEHICLE,
      id: "v2",
      name: "Electric",
      powertrain: "electric" as const,
      fuelConsumptionLPer100Km: null,
      isDefault: false,
      ev,
    };
    writeLocalVehicles([VEHICLE, typo]);
    expect(readLocalVehicles().map((v) => v.ev?.batteryKwh)).toEqual([undefined, 64_000]);
    const corrected = writeLocalVehicles([VEHICLE, { ...typo, ev: { ...ev, batteryKwh: 64 } }]);
    expect(corrected[1]?.ev?.batteryKwh).toBe(64);
    expect(writeLocalVehicles([VEHICLE])).toHaveLength(1);
  });

  it("starts empty when nothing has been stored", () => {
    expect(readLocalVehicles()).toEqual([]);
  });

  it("keeps at most one default vehicle", () => {
    const rows = writeLocalVehicles([
      { ...VEHICLE, id: "a", name: "A", isDefault: true },
      { ...VEHICLE, id: "b", name: "B", isDefault: true },
    ]);
    expect(rows.filter((r) => r.isDefault)).toHaveLength(1);
    expect(rows[0]?.isDefault).toBe(true);
  });

  it("keeps one parked record per vehicle", () => {
    const rows = writeLocalParked([
      {
        id: "p1",
        vehicleId: "v1",
        lat: 51.5,
        lng: 6.6,
        address: null,
        note: null,
        expiresAt: null,
        source: "manual",
        accuracyMeters: null,
        savedAt: "2026-09-01T10:00:00.000Z",
        updatedAt: "2026-09-01T10:00:00.000Z",
      },
      {
        id: "p2",
        vehicleId: "v1",
        lat: 51.6,
        lng: 6.7,
        address: null,
        note: null,
        expiresAt: null,
        source: "manual",
        accuracyMeters: null,
        savedAt: "2026-09-01T11:00:00.000Z",
        updatedAt: "2026-09-01T11:00:00.000Z",
      },
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe("p2");
  });

  it("lists the most recently parked vehicle first after deduplication", () => {
    const pin = {
      id: "p1",
      vehicleId: "v1",
      lat: 51.5,
      lng: 6.6,
      address: null,
      note: null,
      expiresAt: null,
      source: "manual" as const,
      accuracyMeters: null,
      savedAt: "2026-09-01T10:00:00.000Z",
      updatedAt: "2026-09-01T12:00:00.000Z",
    };
    writeLocalParked([
      pin,
      { ...pin, id: "p2", vehicleId: "v2", savedAt: "2026-09-01T11:00:00.000Z" },
      { ...pin, id: "p3", savedAt: "2026-09-01T10:30:00.000Z" },
    ]);
    expect(readLocalParked().map((p) => p.id)).toEqual(["p2", "p3"]);
  });

  it("refuses to clear a partial or many-to-one import", () => {
    writeLocalVehicles([VEHICLE, { ...VEHICLE, id: "v2", name: "Van" }]);
    const before = new Map(storage.map);
    const ids = new Map([["v1", "account"]]);
    expect(() => clearImportedVehicles(ids)).toThrow("Ambiguous");
    ids.set("v2", "account");
    expect(() => clearImportedVehicles(ids)).toThrow("Ambiguous");
    expect(storage.map).toEqual(before);
  });

  it("clears the imported vehicles", () => {
    writeLocalVehicles([VEHICLE]);
    const taken = takeLocalGarage();
    expect(taken.vehicles).toHaveLength(1);
    clearImportedVehicles(new Map([["v1", "account"]]));
    expect(storage.map.get(LOCAL_VEHICLES_KEY)).toBeFalsy();
    expect(readLocalVehicles()).toEqual([]);
    expect(readLocalParked()).toEqual([]);
  });

  it("records the import per user id", () => {
    expect(hasImportedGarageFor("u1")).toBe(false);
    markGarageImported("u1");
    expect(hasImportedGarageFor("u1")).toBe(true);
    expect(hasImportedGarageFor("u2")).toBe(false);
  });
});
