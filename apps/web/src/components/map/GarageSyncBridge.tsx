"use client";

import {
  clearImportedVehicles,
  expectedOwner,
  GARAGE_QUERY_KEY,
  hasImportedGarageFor,
  markGarageImported,
  readLocalVehicles,
  takeLocalGarage,
  useSession,
} from "@openmapx/core";
import * as sdk from "@openmapx/core/garage-sdk";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";

/**
 * Moves a signed-out user's vehicles onto their account the first time they sign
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
    let local: ReturnType<typeof readLocalVehicles>;
    try {
      if (hasImportedGarageFor(userId)) return;
      local = takeLocalGarage().vehicles;
      if (local.length === 0) {
        markGarageImported(userId);
        return;
      }
    } catch {
      // Neither collection may be discarded or marked imported if unreadable.
      return;
    }

    if (new Set(local.map((v) => v.name.trim())).size !== local.length) return;
    let cancelled = false;
    const controller = new AbortController();
    const options = { ...expectedOwner(userId), signal: controller.signal };

    void (async () => {
      try {
        const remote = sdk.unwrapGarageResponse(await sdk.listGarageVehicles(options));
        if (cancelled) return;
        const byName = new Map(remote.vehicles.map((v) => [v.name.trim(), v.id]));
        if (byName.size !== remote.vehicles.length) return;
        const vehicleIds = new Map<string, string>();
        // The account's default car stays its default: a car brought from this
        // browser only becomes the default of an account that has none.
        let accountHasDefault = remote.vehicles.some((v) => v.isDefault);

        for (const vehicle of local) {
          if (cancelled) return;
          const name = vehicle.name.trim();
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

        if (cancelled || JSON.stringify(readLocalVehicles()) !== JSON.stringify(local)) return;
        clearImportedVehicles(vehicleIds);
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
