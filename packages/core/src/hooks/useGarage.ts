import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import * as sdk from "../api/garage-sdk";
import { authClient } from "../auth/client";
import { sessionOwner } from "../auth/sessionOwner";
import { useSession } from "../auth/useSession";
import {
  normalizeParkedDraft,
  normalizeVehicleDraft,
  type ParkedDraft,
  type ParkedLocation,
  type PersonalVehicle,
  readGarageOwner,
  readLocalParked,
  readLocalVehicles,
  type VehicleDraft,
  writeGarageOwner,
  writeLocalParked,
  writeLocalVehicles,
} from "../vehicles";
import type { MutationHookOptions } from "./mutationErrorDisplay";
import { expectedOwner, personalWrite } from "./personalWrite";

export const GARAGE_QUERY_KEY = "garage";

/**
 * Which store the caller's garage lives in. `"local"` is a real identity, not
 * a missing one: it owns its own cache entry, so signing in or out refetches
 * from the right side instead of serving the previous identity's rows.
 *
 * Only an answer from the server names an account. While the session is
 * pending or cannot be read (offline), a browser last known to be signed out
 * keeps using its local garage, and an account's garage is not read: the
 * cookie may by then belong to someone else, whose rows must not land in the
 * remembered account's cache entry. Writes then ask the server whose they are
 * (see `writeIdentity`). Parking always stays on this device.
 */
export function useGarageIdentity(): string | undefined {
  const owner = sessionOwner(useSession());
  const known = owner === undefined ? undefined : (owner ?? "local");
  useEffect(() => {
    try {
      if (known) writeGarageOwner(known);
    } catch {
      // Remembering the identity is optional. Actual vehicle writes still fail.
    }
  }, [known]);
  if (known) return known;
  return readGarageOwner() === "local" ? "local" : undefined;
}

/**
 * The store a write goes to. With the session still unknown the server is
 * asked whose session the request carries, so a write lands in that account,
 * or in the local garage when it carries none; a write that cannot learn it
 * is refused and reported, never misplaced.
 */
async function writeIdentity(identity: string | undefined): Promise<string> {
  if (identity !== undefined) return identity;
  const { data, error } = await authClient.getSession();
  const owner = sessionOwner({ data, error });
  if (owner === undefined) throw new Error("The garage is unavailable until the session is known");
  return owner ?? "local";
}

/** A local row as the server would store it, or the reason it would refuse it. */
function validVehicle(draft: unknown): VehicleDraft {
  const result = normalizeVehicleDraft(draft);
  if (!result.ok) throw new Error(`Vehicle refused: ${result.reason}`);
  return result.value;
}

function validParked(draft: unknown): ParkedDraft {
  const result = normalizeParkedDraft(draft);
  if (!result.ok) throw new Error(`Parking refused: ${result.reason}`);
  return result.value;
}

function nowIso(): string {
  return new Date().toISOString();
}

export function useVehicles() {
  const identity = useGarageIdentity();
  return useQuery({
    queryKey: [GARAGE_QUERY_KEY, "vehicles", identity],
    enabled: identity !== undefined,
    networkMode: identity === "local" ? "always" : "online",
    queryFn: ({ signal }) =>
      identity === "local"
        ? Promise.resolve(readLocalVehicles())
        : sdk
            .listGarageVehicles({ ...expectedOwner(identity), signal })
            .then(sdk.unwrapGarageResponse)
            .then((r) => r.vehicles),
    staleTime: 60_000,
  });
}

export function useParkedLocations() {
  return useQuery({
    queryKey: [GARAGE_QUERY_KEY, "parked"],
    networkMode: "always",
    queryFn: readLocalParked,
    staleTime: 30_000,
  });
}

function garageWrite(identity: string | undefined) {
  return identity === "local" ? ({ networkMode: "always" } as const) : personalWrite;
}

function useInvalidateGarage(queryKey: string[] = [GARAGE_QUERY_KEY]) {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey });
}

export function useCreateVehicle(options: MutationHookOptions = {}) {
  const identity = useGarageIdentity();
  const invalidate = useInvalidateGarage();
  return useMutation({
    ...options,
    ...garageWrite(identity),
    mutationFn: async (draft: VehicleDraft) => {
      const owner = await writeIdentity(identity);
      if (owner !== "local") {
        return sdk.createGarageVehicle(draft, expectedOwner(owner)).then(sdk.unwrapGarageResponse);
      }
      const existing = readLocalVehicles();
      const created: PersonalVehicle = {
        id: crypto.randomUUID(),
        ...validVehicle(draft),
        isDefault: draft.isDefault || existing.length === 0,
        createdAt: nowIso(),
        updatedAt: nowIso(),
      };
      const others = created.isDefault
        ? existing.map((v) => ({ ...v, isDefault: false }))
        : existing;
      writeLocalVehicles([...others, created]);
      return created;
    },
    onSuccess: invalidate,
  });
}

export function useUpdateVehicle(options: MutationHookOptions = {}) {
  const identity = useGarageIdentity();
  const invalidate = useInvalidateGarage();
  return useMutation({
    ...options,
    ...garageWrite(identity),
    mutationFn: async ({ id, ...patch }: Partial<VehicleDraft> & { id: string }) => {
      const owner = await writeIdentity(identity);
      if (owner !== "local") {
        return sdk
          .updateGarageVehicle(id, patch, expectedOwner(owner))
          .then(sdk.unwrapGarageResponse);
      }
      const rows = readLocalVehicles().map((vehicle) =>
        vehicle.id === id
          ? { ...vehicle, ...validVehicle({ ...vehicle, ...patch }), updatedAt: nowIso() }
          : vehicle,
      );
      const promoted = patch.isDefault
        ? rows.map((v) => (v.id === id ? v : { ...v, isDefault: false }))
        : rows;
      writeLocalVehicles(promoted);
      return { ok: true } as const;
    },
    onSuccess: invalidate,
  });
}

export function useDeleteVehicle(options: MutationHookOptions = {}) {
  const identity = useGarageIdentity();
  const invalidate = useInvalidateGarage();
  return useMutation({
    ...options,
    ...garageWrite(identity),
    mutationFn: async (id: string) => {
      const owner = await writeIdentity(identity);
      if (owner !== "local") {
        await sdk.deleteGarageVehicle(id, expectedOwner(owner)).then(sdk.unwrapGarageResponse);
      } else {
        const remaining = readLocalVehicles().filter((vehicle) => vehicle.id !== id);
        // A garage with no default silently deselects the user's car; promote the
        // oldest survivor, mirroring the server.
        const [oldest] = remaining;
        if (oldest && !remaining.some((v) => v.isDefault)) {
          remaining[0] = { ...oldest, isDefault: true };
        }
        writeLocalVehicles(remaining);
      }
      // Deletion has committed. A local cleanup failure must not prevent the refetch.
      try {
        const parked = readLocalParked();
        const remaining = parked.filter((record) => record.vehicleId !== id);
        if (remaining.length !== parked.length) writeLocalParked(remaining);
      } catch {
        return { ok: true, parkingCleanupFailed: true } as const;
      }
      return { ok: true, parkingCleanupFailed: false } as const;
    },
    onSuccess: invalidate,
  });
}

export function useSaveParkedLocation(options: MutationHookOptions = {}) {
  const invalidate = useInvalidateGarage([GARAGE_QUERY_KEY, "parked"]);
  return useMutation({
    ...options,
    networkMode: "always",
    /** The saved pin, or null when it had no place left without deleting another one. */
    mutationFn: async ({
      replacing,
      ...draft
    }: ParkedDraft & {
      /**
       * The only pin this one may replace, as it was when the person chose
       * that, or null for none. A vehicle with another pin is left out then.
       * Without it, the vehicle's pin is replaced.
       */
      replacing?: ParkedLocation | null;
    }) => {
      const at = nowIso();
      const saved: ParkedLocation = {
        id: crypto.randomUUID(),
        ...validParked(draft),
        savedAt: at,
        updatedAt: at,
      };
      // Read, decided and written in one step, so two saves cannot both find the vehicle free.
      const parked = readLocalParked();
      const pinOf = (vehicleId: string | null) =>
        parked.find((record) => record.vehicleId === vehicleId) ?? null;
      const replaced = pinOf(saved.vehicleId);
      if (
        replacing !== undefined &&
        replaced &&
        JSON.stringify(replaced) !== JSON.stringify(replacing)
      ) {
        if (pinOf(null)) return null;
        saved.vehicleId = null;
      }
      writeLocalParked([...parked, saved]);
      return saved;
    },
    onSuccess: invalidate,
  });
}

export function useUpdateParkedLocation(options: MutationHookOptions = {}) {
  const invalidate = useInvalidateGarage([GARAGE_QUERY_KEY, "parked"]);
  return useMutation({
    ...options,
    networkMode: "always",
    mutationFn: async ({
      id,
      agreed,
      ...patch
    }: {
      id: string;
      /** This pin and the new vehicle's own one, as they were when the person agreed to lose the latter. */
      agreed?: ParkedLocation[];
    } & Partial<
      Pick<ParkedLocation, "vehicleId" | "lat" | "lng" | "address" | "note" | "expiresAt">
    >) => {
      const parked = readLocalParked();
      const edited = parked.find((record) => record.id === id);
      if (!edited) throw new Error("No such parking pin");
      const taken =
        patch.vehicleId &&
        parked.find((record) => record.id !== id && record.vehicleId === patch.vehicleId);
      // Also when another tab changed one of the two since the person was asked.
      if (taken && JSON.stringify(agreed) !== JSON.stringify([edited, taken]))
        return { ok: false as const, asked: [edited, taken] };
      writeLocalParked(
        parked
          .filter((record) => record !== taken)
          .map((record) =>
            record === edited
              ? { ...record, ...validParked({ ...record, ...patch }), updatedAt: nowIso() }
              : record,
          ),
      );
      return { ok: true } as const;
    },
    // Also after a refused edit: the pin may be gone.
    onSettled: invalidate,
  });
}

export function useClearParkedLocation(options: MutationHookOptions = {}) {
  const invalidate = useInvalidateGarage([GARAGE_QUERY_KEY, "parked"]);
  return useMutation({
    ...options,
    networkMode: "always",
    mutationFn: async (id: string) => {
      writeLocalParked(readLocalParked().filter((record) => record.id !== id));
      return { ok: true } as const;
    },
    onSuccess: invalidate,
  });
}
