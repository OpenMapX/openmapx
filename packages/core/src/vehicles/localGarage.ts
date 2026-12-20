import z from "zod/v4";
import { garageVehicleSchema } from "../api/contracts/garage/schemas";
import { getStorage } from "../platform/storage";
import { STORAGE_KEYS } from "../platform/storageKeys";
import type { ParkedLocation, PersonalVehicle } from "./types";
import { PARKED_SOURCES } from "./types";
import {
  MAX_VEHICLES_PER_USER as MAX_LOCAL_VEHICLES,
  normalizeParkedDraft,
  normalizeVehicleDraft,
} from "./validate";

export const LOCAL_VEHICLES_KEY = STORAGE_KEYS.garageVehicles.key;
export const LOCAL_PARKED_KEY = STORAGE_KEYS.garageParked.key;
export const GARAGE_IMPORTED_KEY = STORAGE_KEYS.garageImportedFor.key;
export const GARAGE_OWNER_KEY = STORAGE_KEYS.garageOwner.key;

function safeParse(raw: string | null): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

const LOCAL_GARAGE_VERSION = 1;
const id = z.string().trim().min(1);
const timestamp = z.iso.datetime({ offset: true });
const collection = z.strictObject({
  version: z.literal(LOCAL_GARAGE_VERSION),
  rows: z.array(z.unknown()),
});
const vehicleRow = garageVehicleSchema.extend({ id });
const parkedRow = z.strictObject({
  id,
  vehicleId: id.nullable(),
  lat: z.number(),
  lng: z.number(),
  address: z.string().nullable(),
  note: z.string().nullable(),
  expiresAt: timestamp.nullable(),
  source: z.enum(PARKED_SOURCES),
  accuracyMeters: z.number().nonnegative().nullable(),
  savedAt: timestamp,
  updatedAt: timestamp,
});

function readRows(key: string) {
  const raw = getStorage().getString(key);
  if (raw === null) return [];
  return collection.parse(safeParse(raw)).rows;
}

/** At most one default, and the first candidate wins so the choice is stable across reads. */
function withSingleDefault(vehicles: PersonalVehicle[]): PersonalVehicle[] {
  let seen = false;
  return vehicles.map((vehicle) => {
    if (vehicle.isDefault && !seen) {
      seen = true;
      return vehicle;
    }
    return vehicle.isDefault ? { ...vehicle, isDefault: false } : vehicle;
  });
}

/** The newest record per vehicle. */
function oneRecordPerVehicle(parked: ParkedLocation[]): ParkedLocation[] {
  const byVehicle = new Map<string, ParkedLocation>();
  for (const record of parked) {
    const key = record.vehicleId ?? "";
    const existing = byVehicle.get(key);
    if (!existing || Date.parse(record.savedAt) >= Date.parse(existing.savedAt)) {
      byVehicle.set(key, record);
    }
  }
  return [...byVehicle.values()].sort((a, b) => Date.parse(b.savedAt) - Date.parse(a.savedAt));
}

function parseVehicles(rows: unknown[]): PersonalVehicle[] {
  const vehicles = rows.map((row) => {
    const vehicle = vehicleRow.parse(row);
    const result = normalizeVehicleDraft(vehicle);
    if (!result.ok) throw new Error("Invalid local vehicle");
    return { ...vehicle, ...result.value };
  });
  if (
    new Set(vehicles.map((v) => v.id)).size !== vehicles.length ||
    vehicles.length > MAX_LOCAL_VEHICLES
  )
    throw new Error("Invalid local garage");
  return vehicles;
}

function parseParked(rows: unknown[]): ParkedLocation[] {
  const pins = rows.map((row) => {
    const pin = parkedRow.parse(row);
    const result = normalizeParkedDraft(pin);
    if (!result.ok) throw new Error("Invalid parking pin");
    return { ...pin, ...result.value };
  });
  if (new Set(pins.map((p) => p.id)).size !== pins.length) throw new Error("Duplicate parking ID");
  return pins;
}

export function readLocalVehicles(): PersonalVehicle[] {
  return parseVehicles(readRows(LOCAL_VEHICLES_KEY));
}

export class VehicleNameTakenError extends Error {}

/** Writes the normalized list and returns exactly what a later read will yield. */
export function writeLocalVehicles(vehicles: PersonalVehicle[]): PersonalVehicle[] {
  readLocalVehicles();
  const normalized = withSingleDefault(parseVehicles(vehicles));
  if (new Set(normalized.map((v) => v.name)).size !== normalized.length) {
    throw new VehicleNameTakenError("Vehicle name taken");
  }
  getStorage().setString(
    LOCAL_VEHICLES_KEY,
    JSON.stringify({ version: LOCAL_GARAGE_VERSION, rows: normalized }),
  );
  return normalized;
}

export function readLocalParked(): ParkedLocation[] {
  const pins = parseParked(readRows(LOCAL_PARKED_KEY));
  if (new Set(pins.map((pin) => pin.vehicleId)).size !== pins.length)
    throw new Error("Duplicate parking assignment");
  return pins;
}

export function writeLocalParked(parked: ParkedLocation[]): ParkedLocation[] {
  readLocalParked();
  const normalized = oneRecordPerVehicle(parseParked(parked));
  getStorage().setString(
    LOCAL_PARKED_KEY,
    JSON.stringify({ version: LOCAL_GARAGE_VERSION, rows: normalized }),
  );
  return normalized;
}

export function takeLocalGarage(): { vehicles: PersonalVehicle[]; parked: ParkedLocation[] } {
  return { vehicles: readLocalVehicles(), parked: readLocalParked() };
}

/** Keep local pins attached when an imported vehicle gets its account ID. */
export function clearImportedVehicles(vehicleIds: ReadonlyMap<string, string>): void {
  const vehicles = readLocalVehicles();
  if (
    vehicleIds.size !== vehicles.length ||
    new Set(vehicleIds.values()).size !== vehicles.length ||
    vehicles.some((v) => !vehicleIds.get(v.id))
  )
    throw new Error("Ambiguous vehicle import");
  const parked = readLocalParked();
  if (parked.some((pin) => pin.vehicleId && vehicleIds.has(pin.vehicleId))) {
    writeLocalParked(
      parked.map((pin) => ({
        ...pin,
        vehicleId: pin.vehicleId ? (vehicleIds.get(pin.vehicleId) ?? pin.vehicleId) : null,
      })),
    );
  }
  getStorage().remove(LOCAL_VEHICLES_KEY);
}

export function hasImportedGarageFor(userId: string): boolean {
  const raw = safeParse(getStorage().getString(GARAGE_IMPORTED_KEY));
  return Array.isArray(raw) && raw.includes(userId);
}

export function markGarageImported(userId: string): void {
  const raw = safeParse(getStorage().getString(GARAGE_IMPORTED_KEY));
  const ids = Array.isArray(raw) ? raw.filter((id): id is string => typeof id === "string") : [];
  if (ids.includes(userId)) return;
  getStorage().setString(GARAGE_IMPORTED_KEY, JSON.stringify([...ids, userId]));
}

/**
 * Whose garage this browser last knew it was showing: an account id, or
 * `"local"` for the signed-out garage. While the session cannot be read (at
 * startup, or offline) only a known local vehicle list can be read.
 */
export function readGarageOwner(): string | null {
  const owner = getStorage().getString(GARAGE_OWNER_KEY);
  return owner ? owner : null;
}

export function writeGarageOwner(owner: string): void {
  if (getStorage().getString(GARAGE_OWNER_KEY) !== owner) {
    getStorage().setString(GARAGE_OWNER_KEY, owner);
  }
}
