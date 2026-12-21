"use client";
import { useContext, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { AdminDraftContext } from "./adminDraftContext";
import { AdminDraftStore } from "./adminDraftStore";

type Values = Record<string, unknown>;
export function useAdminDraft({
  id,
  baseline,
  editableKeys,
  resumeLinks,
  signature,
  ready = true,
}: {
  id: string;
  baseline: Values;
  editableKeys: readonly string[];
  resumeLinks?: Record<string, string | null>;
  signature: string;
  ready?: boolean;
}) {
  const shared = useContext(AdminDraftContext);
  const [local] = useState(() => new AdminDraftStore());
  const store = shared ?? local;
  const entryId = JSON.stringify([id, signature]);
  const getSnapshot = () => store.readSnapshot(entryId);
  const snapshot = useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
  const generation = snapshot.generation;
  const baselineKey = JSON.stringify(baseline, (_key, value) =>
      value === undefined ? null : value,
    ),
    keys = JSON.stringify(editableKeys),
    links = JSON.stringify(resumeLinks ?? null);
  useLayoutEffect(() => {
    if (!ready) return;
    store.reconcile(
      entryId,
      JSON.parse(baselineKey),
      JSON.parse(keys),
      generation,
      JSON.parse(links) ?? undefined,
    );
  }, [store, entryId, baselineKey, keys, links, generation, ready]);
  // On the first render only, before the layout reconciliation, show the fresh allowlist.
  const values = {
    ...Object.fromEntries(Object.entries(baseline).filter(([key]) => editableKeys.includes(key))),
    ...snapshot.values,
  };
  return {
    values,
    dirty: snapshot.dirtyKeys.length > 0,
    dirtyKeys: snapshot.dirtyKeys,
    conflicts: snapshot.conflicts,
    setValues(next: Values | ((previous: Values) => Values)) {
      if (!store.has(entryId))
        store.reconcile(
          entryId,
          JSON.parse(baselineKey),
          JSON.parse(keys),
          generation,
          JSON.parse(links) ?? undefined,
        );
      store.update(
        entryId,
        typeof next === "function" ? next(store.read(entryId).values) : next,
        generation,
      );
    },
    discard: (keys?: readonly string[]) => store.discard(entryId, keys),
    keepEdits: (keys?: readonly string[]) => store.keepEdits(entryId, keys),
    acknowledge: (submitted: Values) => store.acknowledge(entryId, submitted, generation),
  };
}
