import { useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { isApiClientError } from "../api/client";
import * as sdk from "../api/saved-sdk";
import { sessionOwner } from "../auth/sessionOwner";
import { useSession } from "../auth/useSession";
import { isPlaceAlias, isSavedReference } from "../types/placeIds";
import { expectedOwner, OfflineWriteError, personalWrite } from "./personalWrite";

export type { ImportPlacesInput, ImportPlacesResult } from "../api/contracts/saved";

import type { ImportPlacesInput, SavedPlace } from "../api/contracts/saved";
import type { MutationHookOptions } from "./mutationErrorDisplay";

/**
 * Saved data lives on the server per account, so a signed-out visitor has none
 * to fetch. Cached data (the offline mirror seeds it) is still served while the
 * queries are disabled.
 */
export function useSavedOwner() {
  const owner = sessionOwner(useSession());
  // Undefined array elements hash like null. Keep unresolved reads distinct from sign-out.
  return owner === undefined ? false : owner;
}

export function useSavedJourneys() {
  const owner = useSavedOwner();
  return useQuery({
    queryKey: ["savedJourneys", owner],
    queryFn: ({ signal }) =>
      sdk.listSavedJourneys({ ...expectedOwner(owner), signal }).then(sdk.unwrapSavedResponse),
    enabled: typeof owner === "string",
  });
}

export function useSaveJourney(options: MutationHookOptions = {}) {
  const queryClient = useQueryClient();
  const owner = useSavedOwner();
  return useMutation({
    ...options,
    ...personalWrite,
    mutationFn: (
      trip:
        | { name: string; intent: sdk.JourneyIntent }
        | { id: string; name: string }
        | sdk.UnavailableJourney
        | { id: string },
    ) => {
      const headers = expectedOwner(owner);
      if ("intent" in trip)
        return sdk.createSavedJourney(trip, headers).then(sdk.unwrapSavedResponse);
      if ("name" in trip)
        return sdk
          .renameSavedJourney(trip.id, { name: trip.name }, headers)
          .then(sdk.unwrapSavedResponse);
      if ("state" in trip)
        return sdk
          .deleteUnavailableSavedJourney(trip.id, trip.state, headers)
          .then(sdk.unwrapSavedResponse);
      return sdk.deleteSavedJourney(trip.id, headers).then(sdk.unwrapSavedResponse);
    },
    onSettled: async (_data, error) => {
      if (error && !(isApiClientError(error) && (error.status === 409 || error.status === 404)))
        return;
      const queryKey = ["savedJourneys", owner];
      await queryClient.cancelQueries({ queryKey });
      await queryClient.invalidateQueries({ queryKey });
    },
  });
}

export function useSavedLists() {
  const owner = useSavedOwner();
  return useQuery({
    queryKey: ["savedLists", owner],
    queryFn: ({ signal }) =>
      sdk
        .listSavedLists({ ...expectedOwner(owner), signal })
        .then(sdk.unwrapSavedResponse)
        .then((r) => r.lists),
    enabled: typeof owner === "string",
    staleTime: 60_000,
  });
}

export function useSavedListPlaces(listId: string | null) {
  const owner = useSavedOwner();
  return useQuery({
    queryKey: ["savedListPlaces", owner, listId],
    queryFn: ({ signal }) =>
      sdk
        .listSavedListPlaces(listId ?? "", { ...expectedOwner(owner), signal })
        .then(sdk.unwrapSavedResponse)
        .then((r) => r.places),
    enabled: typeof owner === "string" && listId !== null,
    staleTime: 30_000,
  });
}

/**
 * Whether the known places of a list miss a change made here, such as an import, that is just
 * being read. Places that are only some time old do not count.
 */
export function useSavedListOutdated(listId: string | null): boolean {
  const owner = useSavedOwner();
  const queryClient = useQueryClient();
  const { isFetching } = useSavedListPlaces(listId);
  const state = queryClient.getQueryState(["savedListPlaces", owner, listId]);
  return isFetching && state?.isInvalidated === true;
}

export function useLabeledPlaces() {
  const owner = useSavedOwner();
  return useQuery({
    queryKey: ["labeledPlaces", owner],
    queryFn: ({ signal }) =>
      sdk
        .listSavedLabels({ ...expectedOwner(owner), signal })
        .then(sdk.unwrapSavedResponse)
        .then((r) => r.labels),
    enabled: typeof owner === "string",
    staleTime: 60_000,
  });
}

export function savedCheckKey(
  owner: ReturnType<typeof useSavedOwner>,
  placeId: string | null,
  ids?: Record<string, string>,
) {
  const keys = Object.fromEntries(
    Object.entries(ids ?? {}).filter(
      ([scheme, value]) =>
        isPlaceAlias(scheme) &&
        isSavedReference(scheme, value) &&
        !placeId?.startsWith(`${scheme}:`),
    ),
  );
  return ["savedCheck", owner, placeId, ...(Object.keys(keys).length > 0 ? [keys] : [])] as const;
}
export function useIsSaved(placeId: string | null, ids?: Record<string, string>) {
  const owner = useSavedOwner();
  const queryKey = savedCheckKey(owner, placeId, ids);
  return useQuery({
    queryKey,
    queryFn: ({ signal }) =>
      sdk
        .checkSavedPlace(
          {
            placeId: placeId ?? "",
            ...(queryKey[3] ? { ids: JSON.stringify(queryKey[3]) } : {}),
          },
          { ...expectedOwner(owner), signal },
        )
        .then(sdk.unwrapSavedResponse)
        .then((r) => r.listIds),
    enabled: typeof owner === "string" && placeId !== null,
    staleTime: 30_000,
  });
}

export function useCreateList(options: MutationHookOptions = {}) {
  const queryClient = useQueryClient();
  const owner = useSavedOwner();
  return useMutation({
    ...options,
    ...personalWrite,
    mutationFn: (data: sdk.CreateSavedListInput) =>
      sdk.createSavedList(data, expectedOwner(owner)).then(sdk.unwrapSavedResponse),
    // Callers open the new list next, so they wait until the lists include it.
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["savedLists", owner] }),
  });
}

type ImportRequest = ImportPlacesInput & { signal?: AbortSignal };
type ImportTargets = Set<string | undefined>;

const IMPORT_THROTTLE_RETRIES = 10;

export function useImportPlaces({
  waitForRetry,
  ...options
}: MutationHookOptions & {
  waitForRetry?: (seconds: number, signal?: AbortSignal) => Promise<void>;
} = {}) {
  const queryClient = useQueryClient();
  const owner = useSavedOwner();
  const refresh = (targets: ImportTargets) => {
    if (!targets.size) return;
    void queryClient.invalidateQueries({ queryKey: ["savedLists", owner] });
    for (const listId of targets) {
      if (!listId) continue;
      // Also while the list is closed: it opens next and shows what was imported.
      void queryClient.invalidateQueries({
        queryKey: ["savedListPlaces", owner, listId],
        refetchType: "all",
      });
    }
    void queryClient.invalidateQueries({ queryKey: ["savedCheck", owner] });
  };
  const mutation = useMutation({
    ...options,
    ...personalWrite,
    mutationFn: async ({ signal, target, places }: ImportRequest & { batch?: ImportTargets }) => {
      // Keep throttled batches pending so the user cannot start a second copy
      // or see a failure notice during the server's requested wait.
      for (let attempt = 0; ; attempt++) {
        try {
          const result = await sdk.importSavedPlaces(
            { target, places },
            { ...expectedOwner(owner), signal },
          );
          return sdk.unwrapSavedResponse(result);
        } catch (error) {
          if (
            !waitForRetry ||
            !isApiClientError(error) ||
            error.status !== 429 ||
            attempt >= IMPORT_THROTTLE_RETRIES
          )
            throw error;
          await waitForRetry(Math.max(1, error.retryAfterSeconds ?? 5), signal);
        }
      }
    },
    onSettled: (result, error, { batch, target }) => {
      if (isApiClientError(error) && error.status >= 400 && error.status < 500) return;
      // A lost response can leave a newly created list with no known ID.
      const id = result?.listId ?? ("listId" in target ? target.listId : undefined);
      if (batch) batch.add(id);
      else refresh(new Set([id]));
    },
  });

  // Keep the affected lists local to this run, including retries, partial
  // failures and a dialog closing before the final response.
  const runBatches = async <T>(
    run: (send: (input: ImportRequest) => Promise<sdk.ImportPlacesResult>) => Promise<T>,
  ) => {
    const batch: ImportTargets = new Set();
    try {
      return await run((input) => mutation.mutateAsync({ ...input, batch }));
    } finally {
      refresh(batch);
    }
  };
  return { ...mutation, runBatches };
}

export function useUpdateList(options: MutationHookOptions = {}) {
  const queryClient = useQueryClient();
  const owner = useSavedOwner();
  return useMutation({
    ...options,
    ...personalWrite,
    mutationFn: ({ id, ...data }: sdk.UpdateSavedListInput & { id: string }) =>
      sdk.updateSavedList(id, data, expectedOwner(owner)).then(sdk.unwrapSavedResponse),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["savedLists", owner] });
    },
  });
}

export function useDeleteList(options: MutationHookOptions = {}) {
  const queryClient = useQueryClient();
  const owner = useSavedOwner();
  return useMutation({
    ...options,
    ...personalWrite,
    mutationFn: (id: string) =>
      sdk.deleteSavedList(id, expectedOwner(owner)).then(sdk.unwrapSavedResponse),
    onSuccess: async (_data, id) => {
      void queryClient.invalidateQueries({ queryKey: ["savedLists", owner] });
      queryClient.removeQueries({ queryKey: ["savedListPlaces", owner, id], exact: true });
      // Invalidation can reuse an initial fetch with no cached data. Discard
      // that pre-deletion response before starting the membership refresh.
      await queryClient.cancelQueries({ queryKey: ["savedCheck", owner] });
      void queryClient.invalidateQueries({ queryKey: ["savedCheck", owner] });
    },
  });
}

export function useSavePlace(options: MutationHookOptions = {}) {
  const queryClient = useQueryClient();
  const owner = useSavedOwner();
  return useMutation({
    ...options,
    ...personalWrite,
    mutationFn: ({ listId, ...data }: sdk.CreateSavedPlaceInput & { listId: string }) =>
      sdk.createSavedPlace(listId, data, expectedOwner(owner)).then(sdk.unwrapSavedResponse),
    onSuccess: (_data, vars) => {
      void queryClient.invalidateQueries({ queryKey: ["savedLists", owner] });
      void queryClient.invalidateQueries({ queryKey: ["savedListPlaces", owner, vars.listId] });
      void queryClient.invalidateQueries({ queryKey: ["savedCheck", owner] });
    },
  });
}

/** Removes a place only while it is in the list and has the note that the person saw. */
export function useRemovePlace(options: MutationHookOptions = {}) {
  const queryClient = useQueryClient();
  const owner = useSavedOwner();
  return useMutation({
    ...options,
    ...personalWrite,
    mutationFn: ({ id, listId, note }: Pick<sdk.SavedPlace, "id" | "listId" | "note">) =>
      sdk
        .removeSavedPlace(id, { listId, note }, expectedOwner(owner))
        .then(sdk.unwrapSavedResponse),
    onSettled: (_data, error) => {
      if (error && !(isApiClientError(error) && (error.status === 409 || error.status === 404)))
        return;
      void queryClient.invalidateQueries({ queryKey: ["savedLists", owner] });
      void queryClient.invalidateQueries({ queryKey: ["savedListPlaces", owner] });
      void queryClient.invalidateQueries({ queryKey: ["savedCheck", owner] });
    },
  });
}

/** A lost reply or server error can follow a committed write. */
export function isSavedPlaceUpdateRejected(error: unknown) {
  return (
    error instanceof OfflineWriteError ||
    (isApiClientError(error) && error.status >= 400 && error.status < 500)
  );
}

export function useUpdatePlace(id: string, options: MutationHookOptions = {}) {
  const queryClient = useQueryClient();
  const owner = useSavedOwner();
  const mutationKey = ["updateSavedPlace", owner, id];
  const noteWrites = useMutationState({
    filters: { mutationKey },
    select: ({ mutationId, state }) => {
      const note = (state.variables as sdk.UpdateSavedPlaceInput | undefined)?.note;
      if (note === undefined) return undefined;
      return { id: mutationId, value: note ?? "", status: state.status, error: state.error };
    },
  });
  const mutation = useMutation({
    ...options,
    ...personalWrite,
    // A second editor can open before the previous save reaches the server.
    mutationKey,
    scope: { id: `saved-place:${owner}:${id}` },
    mutationFn: (data: sdk.UpdateSavedPlaceInput) =>
      sdk
        .updateSavedPlace(id, data, { ...expectedOwner(owner), timeoutMs: 30_000 })
        .then(sdk.unwrapSavedResponse),
    onSuccess: (_data, { note }) => {
      if (note === undefined) return;
      // The editor can reopen before the list refresh returns. Publish only
      // the confirmed change and let the next server response supersede it.
      queryClient.setQueriesData<SavedPlace[]>(
        { queryKey: ["savedListPlaces", owner] },
        (places) => {
          if (!places?.some((place) => place.id === id)) return;
          return places.map((place) => (place.id === id ? { ...place, note } : place));
        },
      );
    },
    onSettled: (_data, error, { listId }) => {
      if (isSavedPlaceUpdateRejected(error)) return;
      void queryClient.invalidateQueries({ queryKey: ["savedListPlaces", owner] });
      if (listId === undefined) return;
      void queryClient.invalidateQueries({ queryKey: ["savedLists", owner] });
      void queryClient.invalidateQueries({ queryKey: ["savedCheck", owner] });
    },
  });
  const discardFailedNotes = () => {
    const cache = queryClient.getMutationCache();
    for (const failed of cache.findAll({ mutationKey, exact: true, status: "error" })) {
      const data = failed.state.variables as sdk.UpdateSavedPlaceInput | undefined;
      if (data?.note !== undefined) cache.remove(failed);
    }
  };
  return {
    ...mutation,
    noteWrites: noteWrites.filter((write) => write !== undefined),
    discardFailedNotes,
  };
}

export function useUpdateLabel(options: MutationHookOptions = {}) {
  const queryClient = useQueryClient();
  const owner = useSavedOwner();
  return useMutation({
    ...options,
    ...personalWrite,
    mutationFn: ({ label, ...data }: sdk.WriteSavedLabelInput & { label: string }) =>
      sdk.writeSavedLabel(label, data, expectedOwner(owner)).then(sdk.unwrapSavedResponse),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["labeledPlaces", owner] });
    },
  });
}

export function useDeleteLabel(options: MutationHookOptions = {}) {
  const queryClient = useQueryClient();
  const owner = useSavedOwner();
  return useMutation({
    ...options,
    ...personalWrite,
    mutationFn: (label: string) =>
      sdk.deleteSavedLabel(label, expectedOwner(owner)).then(sdk.unwrapSavedResponse),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["labeledPlaces", owner] });
    },
  });
}

/** Account-keyed bounded projection for the installed shell's last-sync car cache. */
/**
 * Saved places for the Android Auto destinations list. `enabled` must only be true
 * inside the installed app that asked for them: ordinary web sessions never fetch.
 */
export function useCarSavedPlaces(enabled = false) {
  const { data: session } = useSession();
  const account = session?.user?.id ?? null;
  const queryClient = useQueryClient();
  useEffect(
    () =>
      queryClient.getQueryCache().subscribe((event) => {
        if (event.type !== "updated" || event.action.type !== "invalidate") return;
        if (!enabled) return;
        if (
          event.query.queryKey[1] === account &&
          ["savedLists", "savedListPlaces"].includes(String(event.query.queryKey[0]))
        ) {
          void queryClient.invalidateQueries({ queryKey: ["carSavedPlaces", account] });
        }
      }),
    [queryClient, account, enabled],
  );
  return useQuery({
    queryKey: ["carSavedPlaces", account],
    enabled: enabled && account !== null,
    queryFn: async ({ signal }) => {
      const lists = sdk.unwrapSavedResponse(
        await sdk.listSavedLists({ ...expectedOwner(account), signal }),
      ).lists;
      const places: Array<{ id: string; name: string; lng: number; lat: number }> = [];
      for (const list of lists.slice(0, 50)) {
        if (places.length >= 50) break;
        const response = sdk.unwrapSavedResponse(
          await sdk.listSavedListPlaces(list.id, { ...expectedOwner(account), signal }),
        );
        places.push(...response.places.slice(0, 50 - places.length));
      }
      return places;
    },
    staleTime: 30_000,
  });
}
