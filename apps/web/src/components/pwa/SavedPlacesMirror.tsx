"use client";

import type { LabeledPlace, SavedList, SavedPlace } from "@openmapx/core";
import { STORAGE_KEYS, useSavedOwner } from "@openmapx/core";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { idbDelete, idbGet, idbSet } from "@/lib/idbStore";
import {
  isOfflineSavedPlacesEnabled,
  useOfflineSavedPlacesEnabled,
} from "@/lib/offlineSavedPlaces";
import { localStorageAdapter } from "@/lib/storage";
import { createManagedTimeout } from "@/lib/timers";
import { useMarkMirrorAvailable } from "@/providers/SessionAuthorityBoundary";

export const SAVED_PLACES_MIRROR_KEY = STORAGE_KEYS.savedPlacesMirror.key;
/** Version of the stored mirror record; a record of any other version is dropped. */
export const SAVED_PLACES_MIRROR_VERSION = 1;
const generationKey = STORAGE_KEYS.savedMirrorGeneration.key;

function generationPrefix(userId: string) {
  return `${JSON.stringify(userId)}:`;
}

// Sign-out and account deletion retire the token shared by all tabs. A later
// sign-in creates a new one even if a suspended writer missed the storage event.
function writerGeneration(userId: string) {
  const existing = localStorageAdapter.getString(generationKey);
  const prefix = generationPrefix(userId);
  if (existing?.startsWith(prefix)) return existing;
  try {
    const generation = prefix + crypto.randomUUID();
    localStorageAdapter.setString(generationKey, generation);
    return generation;
  } catch {
    return null;
  }
}

const MIRROR_KEY = SAVED_PLACES_MIRROR_KEY;
const SAVED_QUERY_ROOTS = [
  "savedLists",
  "labeledPlaces",
  "savedListPlaces",
  "savedCheck",
  "savedJourneys",
];

interface StoredSavedMirror extends SavedMirror {
  version: typeof SAVED_PLACES_MIRROR_VERSION;
}

interface SavedMirror {
  /** Owner of the mirror, so one user's saved data is never seeded for another. */
  userId?: string;
  lists?: SavedList[];
  labels?: LabeledPlace[];
  listPlaces?: Record<string, SavedPlace[]>;
}

/** Drop the cached saved-data queries (memory only). */
function removeSavedQueries(queryClient: QueryClient, owner: string | false): void {
  for (const root of SAVED_QUERY_ROOTS) {
    // Removing a query alone leaves current observers showing its last value.
    // Offline reads have no network source, so resetting cannot refetch them.
    if (owner === false) void queryClient.resetQueries({ queryKey: [root, false] });
    queryClient.removeQueries({ queryKey: [root, owner] });
  }
}

/** Drop the persisted mirror and the cached saved-data queries. */
function dropSavedCaches(queryClient: QueryClient): Promise<void> {
  removeSavedQueries(queryClient, false);
  return idbDelete(MIRROR_KEY);
}

/**
 * Opt-in, read-only offline copy of saved lists, places and labels. While the
 * session is unknown, anyone using this browser may see the last copy. Once
 * resolved, only the matching user can load it. A confirmed sign-out or
 * account change drops the previous user's data.
 */
export function SavedPlacesMirror(): null {
  const queryClient = useQueryClient();
  const owner = useSavedOwner();
  // A tab can retain a signed-out session until it regains focus. Clean up
  // on sign-out, but don't repeat it when another tab enables its own copy.
  const enabled = useOfflineSavedPlacesEnabled() && owner !== null;
  const markMirrorAvailable = useMarkMirrorAvailable();
  const prevOwnerRef = useRef<string | null | false | undefined>(undefined);

  // Release private query data on session changes even with offline storage
  // disabled. Toggling the preference must leave the live account cache intact.
  useEffect(() => {
    if (owner === null) return;
    const onClear = (event: StorageEvent) => {
      if (event.key === null) removeSavedQueries(queryClient, owner);
    };
    window.addEventListener("storage", onClear);
    return () => {
      window.removeEventListener("storage", onClear);
      removeSavedQueries(queryClient, owner);
    };
  }, [queryClient, owner]);

  useEffect(() => {
    // The server snapshot is always off. Check the browser choice before
    // deleting old automatic copies or starting any IndexedDB read.
    if (owner === null || !isOfflineSavedPlacesEnabled()) {
      prevOwnerRef.current = null;
      try {
        localStorageAdapter.remove(generationKey);
      } catch {
        // A blocked localStorage must not prevent IndexedDB cleanup.
      }
      void dropSavedCaches(queryClient);
      return;
    }
    if (!enabled) return;
    const prev = prevOwnerRef.current;
    prevOwnerRef.current = owner;
    // Only a known signed-in user's results are mirrored.
    const userId = typeof owner === "string" ? owner : null;

    let cancelled = false;
    const mirror: SavedMirror = {};
    const deletedListIds = new Set<string>();
    const writeTimer = createManagedTimeout();

    let generation = userId ? writerGeneration(userId) : null;
    const current = () =>
      !cancelled &&
      prevOwnerRef.current === userId &&
      generation !== null &&
      isOfflineSavedPlacesEnabled() &&
      localStorageAdapter.getString(generationKey) === generation;
    const scheduleWrite = () => {
      if (!userId || writeTimer.isPending() || !current()) return;
      writeTimer.schedule(() => {
        if (!current()) return;
        mirror.userId = userId;
        const stored: StoredSavedMirror = { ...mirror, version: SAVED_PLACES_MIRROR_VERSION };
        void idbSet(MIRROR_KEY, stored, current);
      }, 1000);
    };

    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== generationKey) return;
      if (
        owner === false &&
        (!event.newValue ||
          (mirror.userId && !event.newValue.startsWith(generationPrefix(mirror.userId))))
      ) {
        // Another tab signed out or switched accounts during the session check.
        cancelled = true;
        removeSavedQueries(queryClient, false);
      }
      // Two tabs may both have read an empty slot. Follow only a direct
      // replacement of our own token, never a new sign-in after removal.
      if (
        userId &&
        generation &&
        event.oldValue === generation &&
        event.newValue?.startsWith(generationPrefix(userId))
      ) {
        generation = event.newValue;
        if (mirror.lists || mirror.labels || mirror.listPlaces) scheduleWrite();
      } else if (
        userId &&
        (event.newValue === null || event.oldValue === generation) &&
        !current()
      ) {
        cancelled = true;
        writeTimer.cancel();
      }
    };
    window.addEventListener("storage", onStorage);

    const updateLists = (lists: SavedList[]) => {
      const retainedIds = new Set(lists.map((list) => list.id));
      for (const list of mirror.lists ?? []) {
        if (!retainedIds.has(list.id)) deletedListIds.add(list.id);
      }
      for (const id of retainedIds) deletedListIds.delete(id);
      mirror.lists = lists;
      for (const listId of Object.keys(mirror.listPlaces ?? {})) {
        if (deletedListIds.has(listId)) delete mirror.listPlaces?.[listId];
      }
    };

    const hydrate = async () => {
      // The previous account's data must not reach whoever uses the device next.
      if (typeof prev === "string" && prev !== owner) {
        await dropSavedCaches(queryClient);
        return;
      }
      const record = await idbGet<Partial<StoredSavedMirror>>(MIRROR_KEY);
      if (cancelled || !isOfflineSavedPlacesEnabled()) return;
      if (
        record &&
        (record.version !== SAVED_PLACES_MIRROR_VERSION ||
          typeof record.userId !== "string" ||
          !record.userId)
      ) {
        await idbDelete(MIRROR_KEY);
        return;
      }
      const { version: _version, ...stored } = record ?? {};
      // A known user only ever gets a mirror stamped with their own id.
      if (record && userId && stored.userId !== userId) {
        if (!generation || current()) await dropSavedCaches(queryClient);
        return;
      }
      if (owner === false && record?.userId) markMirrorAvailable?.(record.userId);
      // Network results may have arrived while IndexedDB was reading. Preserve
      // current cache data before merging/seeding the older stored snapshot.
      const lists =
        queryClient.getQueryData<SavedList[]>(["savedLists", owner]) ??
        mirror.lists ??
        stored.lists;
      const labels =
        queryClient.getQueryData<LabeledPlace[]>(["labeledPlaces", owner]) ??
        mirror.labels ??
        stored.labels;
      const listPlaces = { ...stored.listPlaces, ...mirror.listPlaces };
      for (const query of queryClient
        .getQueryCache()
        .findAll({ queryKey: ["savedListPlaces", owner] })) {
        const id = query.queryKey[2];
        if (typeof id === "string" && query.state.data !== undefined) {
          listPlaces[id] = query.state.data as SavedPlace[];
        }
      }
      // The user may enable offline access after these queries have loaded.
      if (!lists && !labels && !Object.keys(listPlaces).length) return;
      Object.assign(mirror, stored, { labels, listPlaces });
      if (lists) updateLists(lists);
      // Seed the cache only where it's still empty, so fresher network data is
      // never clobbered.
      if (mirror.lists && queryClient.getQueryData(["savedLists", owner]) === undefined) {
        queryClient.setQueryData(["savedLists", owner], mirror.lists);
      }
      if (mirror.labels && queryClient.getQueryData(["labeledPlaces", owner]) === undefined) {
        queryClient.setQueryData(["labeledPlaces", owner], mirror.labels);
      }
      for (const [listId, places] of Object.entries(mirror.listPlaces ?? {})) {
        if (queryClient.getQueryData(["savedListPlaces", owner, listId]) === undefined) {
          queryClient.setQueryData(["savedListPlaces", owner, listId], places);
        }
      }
      scheduleWrite();
    };
    void hydrate();

    // Mirror successful saved-places query results into IndexedDB.
    const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
      if (!userId) return; // never mirror anonymous / 401 results
      // Observer changes, invalidations and GC carry old data, not fresh results.
      if (event.type !== "updated" || event.action.type !== "success") return;
      const key = event.query.queryKey;
      if (key[1] !== userId) return;
      const root = key[0];
      if (root !== "savedLists" && root !== "labeledPlaces" && root !== "savedListPlaces") return;
      if (event.query.state.status !== "success") return;
      if (root === "savedLists") {
        updateLists(event.query.state.data as SavedList[]);
      } else if (root === "labeledPlaces") {
        mirror.labels = event.query.state.data as LabeledPlace[];
      } else if (typeof key[2] === "string") {
        // A late result for a deleted list must not revive its offline places.
        if (deletedListIds.has(key[2])) return;
        mirror.listPlaces = {
          ...(mirror.listPlaces ?? {}),
          [key[2]]: event.query.state.data as SavedPlace[],
        };
      }
      scheduleWrite();
    });

    return () => {
      cancelled = true;
      writeTimer.cancel();
      window.removeEventListener("storage", onStorage);
      unsubscribe();
    };
  }, [queryClient, owner, markMirrorAvailable, enabled]);

  return null;
}
