"use client";

import {
  clearLocalGarage,
  expectedOwner,
  GARAGE_QUERY_KEY,
  hasImportedGarageFor,
  markGarageImported,
  takeLocalGarage,
  useSession,
} from "@openmapx/core";
import * as sdk from "@openmapx/core/garage-sdk";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";

/**
 * Moves a signed-out user's garage onto their account the first time they sign
 * in, then gets out of the way.
 *
 * Server rows always win: a name collision keeps the account's vehicle and
 * drops the local one, so signing in on a second device cannot silently
 * replace the car the user already described. Any failure leaves both the local
 * rows and the "imported" marker untouched, so the next mount tries again
 * rather than losing data to a dropped connection.
 */
export function GarageSyncBridge() {
  const { data: session } = useSession();
  const userId = session?.user?.id ?? null;
  const queryClient = useQueryClient();

  useEffect(() => {
    if (!userId) return;
    if (hasImportedGarageFor(userId)) return;

    const local = takeLocalGarage();
    if (local.vehicles.length === 0 && local.parked.length === 0) {
      try {
        markGarageImported(userId);
      } catch {
        // An empty garage can retry the optional marker on the next mount.
      }
      return;
    }

    let cancelled = false;
    const controller = new AbortController();
    const options = { ...expectedOwner(userId), signal: controller.signal };

    void (async () => {
      try {
        const remote = sdk.unwrapGarageResponse(await sdk.listGarageVehicles(options));
        if (cancelled) return;
        const parking = sdk.unwrapGarageResponse(await sdk.listGarageParking(options));
        if (cancelled) return;
        const byName = new Map(remote.vehicles.map((v) => [v.name.trim().toLowerCase(), v.id]));
        const vehicleIds = new Map<string, string>();
        const parkedIds = new Set(parking.parked.map((p) => p.vehicleId));
        // The account's default car stays its default: a car brought from this
        // browser only becomes the default of an account that has none.
        let accountHasDefault = remote.vehicles.some((v) => v.isDefault);

        for (const vehicle of local.vehicles) {
          if (cancelled) return;
          const name = vehicle.name.trim().toLowerCase();
          const existingId = byName.get(name);
          if (existingId) {
            vehicleIds.set(vehicle.id, existingId);
            continue;
          }
          const { id: _id, createdAt: _createdAt, updatedAt: _updatedAt, ...draft } = vehicle;
          const isDefault = draft.isDefault && !accountHasDefault;
          const created = sdk.unwrapGarageResponse(
            await sdk.createGarageVehicle({ ...draft, isDefault }, options),
          );
          if (isDefault) accountHasDefault = true;
          byName.set(name, created.id);
          vehicleIds.set(vehicle.id, created.id);
        }

        for (const record of local.parked) {
          const { id: _id, savedAt: _savedAt, updatedAt: _updatedAt, ...draft } = record;
          if (cancelled) return;
          const vehicleId = record.vehicleId === null ? null : vehicleIds.get(record.vehicleId);
          if (vehicleId === undefined) throw new Error("Parking vehicle was not imported");
          // Account pins also win on retries after a partially completed import.
          if (parkedIds.has(vehicleId)) continue;
          sdk.unwrapGarageResponse(await sdk.saveGarageParking({ ...draft, vehicleId }, options));
          parkedIds.add(vehicleId);
        }

        if (cancelled || JSON.stringify(takeLocalGarage()) !== JSON.stringify(local)) return;
        clearLocalGarage();
        markGarageImported(userId);
        await queryClient.invalidateQueries({ queryKey: [GARAGE_QUERY_KEY] });
      } catch {
        // Leave the local rows and the marker alone; the next mount retries.
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [userId, queryClient]);

  return null;
}
