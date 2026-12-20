import { getStorage } from "../platform/storage";
import { STORAGE_KEYS } from "../platform/storageKeys";
import type { ParkedLocation, PersonalVehicle } from "./types";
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

function readJsonArray(key: string): unknown[] {
  const parsed = safeParse(getStorage().getString(key));
  return Array.isArray(parsed) ? parsed : [];
}

function timestamps(row: Record<string, unknown>, fallback: string) {
  const at = (value: unknown) => (typeof value === "string" && value !== "" ? value : fallback);
  return { createdAt: at(row.createdAt), updatedAt: at(row.updatedAt) };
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
  const out: PersonalVehicle[] = [];
  for (const row of rows) {
    const result = normalizeVehicleDraft(row);
    if (!result.ok) continue;
    const raw = row as Record<string, unknown>;
    const id = typeof raw.id === "string" && raw.id !== "" ? raw.id : crypto.randomUUID();
    out.push({ id, ...result.value, ...timestamps(raw, new Date().toISOString()) });
  }
  return withSingleDefault(out);
}

function parseParked(rows: unknown[]): ParkedLocation[] {
  const out: ParkedLocation[] = [];
  for (const row of rows) {
    const result = normalizeParkedDraft(row);
    if (!result.ok) continue;
    const raw = row as Record<string, unknown>;
    const id = typeof raw.id === "string" && raw.id !== "" ? raw.id : crypto.randomUUID();
    const now = new Date().toISOString();
    const savedAt = typeof raw.savedAt === "string" && raw.savedAt !== "" ? raw.savedAt : now;
    const updatedAt =
      typeof raw.updatedAt === "string" && raw.updatedAt !== "" ? raw.updatedAt : savedAt;
    out.push({ id, ...result.value, savedAt, updatedAt });
  }
  return oneRecordPerVehicle(out);
}

export function readLocalVehicles(): PersonalVehicle[] {
  return parseVehicles(readJsonArray(LOCAL_VEHICLES_KEY));
}

export class VehicleNameTakenError extends Error {}

/** Writes the normalized list and returns exactly what a later read will yield. */
export function writeLocalVehicles(vehicles: PersonalVehicle[]): PersonalVehicle[] {
  const normalized = parseVehicles(vehicles);
  if (new Set(normalized.map((v) => v.name)).size !== normalized.length) {
    throw new VehicleNameTakenError("Vehicle name taken");
  }
  if (normalized.length > MAX_LOCAL_VEHICLES) throw new Error("Too many vehicles");
  getStorage().setString(LOCAL_VEHICLES_KEY, JSON.stringify(normalized));
  return normalized;
}

export function readLocalParked(): ParkedLocation[] {
  return parseParked(readJsonArray(LOCAL_PARKED_KEY));
}

export function writeLocalParked(parked: ParkedLocation[]): ParkedLocation[] {
  const normalized = parseParked(parked);
  getStorage().setString(LOCAL_PARKED_KEY, JSON.stringify(normalized));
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
