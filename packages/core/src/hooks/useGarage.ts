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
 * (see `writeIdentity`). A signed-in user's parking used to land in the
 * browser-local garage meanwhile, and nothing ever moved it to the account.
 */
export function useGarageIdentity(): string | undefined {
  const owner = sessionOwner(useSession());
  const known = owner === undefined ? undefined : (owner ?? "local");
  useEffect(() => {
    try {
      if (known) writeGarageOwner(known);
    } catch {
      // Remembering the identity is optional. Actual vehicle and parking writes still fail.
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

/** The flagged default, or the sole vehicle when nothing is flagged. */
export function useDefaultVehicle(): PersonalVehicle | null {
  const { data } = useVehicles();
  if (!data) return null;
  return data.find((v) => v.isDefault) ?? (data.length === 1 ? (data[0] ?? null) : null);
}

export function useParkedLocations() {
  const identity = useGarageIdentity();
  return useQuery({
    queryKey: [GARAGE_QUERY_KEY, "parked", identity],
    enabled: identity !== undefined,
    networkMode: identity === "local" ? "always" : "online",
    queryFn: ({ signal }) =>
      identity === "local"
        ? Promise.resolve(readLocalParked())
        : sdk
            .listGarageParking({ ...expectedOwner(identity), signal })
            .then(sdk.unwrapGarageResponse)
            .then((r) => r.parked),
    staleTime: 30_000,
  });
}

function garageWrite(identity: string | undefined) {
  return identity === "local" ? ({ networkMode: "always", retry: false } as const) : personalWrite;
}

function useInvalidateGarage() {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: [GARAGE_QUERY_KEY] });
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
        return sdk.deleteGarageVehicle(id, expectedOwner(owner)).then(sdk.unwrapGarageResponse);
      }
      const remaining = readLocalVehicles().filter((vehicle) => vehicle.id !== id);
      // A garage with no default silently deselects the user's car; promote the
      // oldest survivor, mirroring the server.
      const [oldest] = remaining;
      if (oldest && !remaining.some((v) => v.isDefault)) {
        remaining[0] = { ...oldest, isDefault: true };
      }
      writeLocalVehicles(remaining);
      // The server cascades; locally the same rule has to be applied by hand.
      writeLocalParked(readLocalParked().filter((record) => record.vehicleId !== id));
      return { ok: true } as const;
    },
    onSuccess: invalidate,
  });
}

export function useSaveParkedLocation(options: MutationHookOptions = {}) {
  const identity = useGarageIdentity();
  const invalidate = useInvalidateGarage();
  return useMutation({
    ...options,
    ...garageWrite(identity),
    mutationFn: async (draft: ParkedDraft) => {
      const owner = await writeIdentity(identity);
      if (owner !== "local") {
        return sdk.saveGarageParking(draft, expectedOwner(owner)).then(sdk.unwrapGarageResponse);
      }
      const at = nowIso();
      const saved: ParkedLocation = {
        id: crypto.randomUUID(),
        ...validParked(draft),
        savedAt: at,
        updatedAt: at,
      };
      // writeLocalParked keeps the newest record per vehicle, which is the
      // local equivalent of the server's NULLS NOT DISTINCT constraint.
      writeLocalParked([...readLocalParked(), saved]);
      return saved;
    },
    onSuccess: invalidate,
  });
}

export function useUpdateParkedLocation(options: MutationHookOptions = {}) {
  const identity = useGarageIdentity();
  const invalidate = useInvalidateGarage();
  return useMutation({
    ...options,
    ...garageWrite(identity),
    mutationFn: async ({
      id,
      ...patch
    }: { id: string } & Partial<
      Pick<ParkedLocation, "lat" | "lng" | "address" | "note" | "expiresAt">
    >) => {
      const owner = await writeIdentity(identity);
      if (owner !== "local") {
        return sdk
          .updateGarageParking(id, patch, expectedOwner(owner))
          .then(sdk.unwrapGarageResponse);
      }
      writeLocalParked(
        readLocalParked().map((record) =>
          record.id === id
            ? { ...record, ...validParked({ ...record, ...patch }), updatedAt: nowIso() }
            : record,
        ),
      );
      return { ok: true } as const;
    },
    onSuccess: invalidate,
  });
}

export function useClearParkedLocation(options: MutationHookOptions = {}) {
  const identity = useGarageIdentity();
  const invalidate = useInvalidateGarage();
  return useMutation({
    ...options,
    ...garageWrite(identity),
    mutationFn: async (id: string) => {
      const owner = await writeIdentity(identity);
      if (owner !== "local") {
        return sdk.deleteGarageParking(id, expectedOwner(owner)).then(sdk.unwrapGarageResponse);
      }
      writeLocalParked(readLocalParked().filter((record) => record.id !== id));
      return { ok: true } as const;
    },
    onSuccess: invalidate,
  });
}
