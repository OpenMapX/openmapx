"use client";

import type {
  LngLat,
  ParkedDraft,
  ParkedSource,
  PersonalVehicle,
  TravelMode,
  VehicleKind,
} from "@openmapx/core";
import {
  CALLER_SHOWS_ERRORS,
  readLocalVehicles,
  useGarageIdentity,
  useSaveParkedLocation,
  useVehicles,
} from "@openmapx/core";
import { useCallback } from "react";
import { useForegroundLocation } from "@/lib/mobile/useForegroundLocation";

export type SaveParkingResult = "saved" | "unavailable" | "failed";

interface SaveAtOptions {
  address?: string | null;
  source?: ParkedSource;
  accuracyMeters?: number | null;
  /** How the vehicle was driven here, where that is known. */
  mode?: TravelMode;
}

const DRIVEN_KIND: Partial<Record<TravelMode, VehicleKind>> = {
  driving: "car",
  motorcycle: "motorcycle",
};

/**
 * The vehicle a new pin belongs to: the only one it can be for. A pin replaces
 * the vehicle's previous one, so among several of the kind that was driven the
 * default takes it only while it has none, and a pin saved by hand names no
 * vehicle until one is chosen in the parking panel.
 */
function vehicleToPark(
  vehicles: PersonalVehicle[],
  mode?: TravelMode,
): Pick<ParkedDraft, "vehicleId"> & { onlyIfFree?: boolean } {
  const kind = mode && DRIVEN_KIND[mode];
  const candidates = kind ? vehicles.filter((vehicle) => vehicle.kind === kind) : vehicles;
  if (candidates.length < 2) return { vehicleId: candidates[0]?.id ?? null };
  const preferred = kind && candidates.find((vehicle) => vehicle.isDefault);
  return { vehicleId: preferred?.id ?? null, onlyIfFree: true };
}

/**
 * The one way parking is written. Every entry point goes through here so a
 * saved position always carries the same vehicle assignment, the same source
 * labelling, and the same failure vocabulary.
 *
 * `saveHere` takes a fresh fix rather than reading the last published user
 * location: the marker in the store can be minutes old, and a pin that points
 * at where the user was when the map last updated is worse than no pin.
 */
export function useSaveParking() {
  const save = useSaveParkedLocation(CALLER_SHOWS_ERRORS);
  const { data: vehicles } = useVehicles();
  const local = useGarageIdentity() === "local";
  const requestFix = useForegroundLocation();
  const saveAsync = save.mutateAsync;

  const saveAt = useCallback(
    async (coords: LngLat, options: SaveAtOptions): Promise<SaveParkingResult> => {
      const [lng, lat] = coords;
      try {
        // Another tab, or a sign-in during the GPS fix, can have changed the local garage.
        const garage = local ? readLocalVehicles() : (vehicles ?? []);
        await saveAsync({
          ...vehicleToPark(garage, options.mode),
          lat,
          lng,
          address: options.address ?? null,
          note: null,
          expiresAt: null,
          source: options.source ?? "manual",
          accuracyMeters: options.accuracyMeters ?? null,
        });
        return "saved";
      } catch {
        return "failed";
      }
    },
    [saveAsync, vehicles, local],
  );

  const saveHere = useCallback(
    async (options: Pick<SaveAtOptions, "source" | "mode"> = {}): Promise<SaveParkingResult> => {
      const result = await requestFix();
      if (result.status !== "ok") return "unavailable";
      return saveAt([result.fix.lng, result.fix.lat], {
        ...options,
        source: options.source ?? "device",
        accuracyMeters: result.fix.accuracy ?? null,
      });
    },
    [requestFix, saveAt],
  );

  return { saveAt, saveHere, isSaving: save.isPending };
}
