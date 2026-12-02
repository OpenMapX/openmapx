"use client";

import { extensionStorageKey, getStorage } from "@openmapx/core";
import { useMemo } from "react";
import { useIntegrationSlot } from "@/extension-runtime/slotContext";

export { integrationDatabaseName } from "@openmapx/core";

/** Small values an integration keeps in this browser, under its own key prefix. */
export interface IntegrationStorage {
  get(name: string): string | null;
  set(name: string, value: string): void;
  remove(name: string): void;
}

/**
 * The calling integration's storage: `localStorage` keys
 * `openmapx:ext:<id>:<name>`, where `name` is a kebab-case slug and anything
 * else throws "Invalid storage name". A browser that refuses storage (private
 * mode, a full quota, storage turned off) reads as empty and drops writes, so
 * the integration keeps working without it.
 */
export function useIntegrationStorage(): IntegrationStorage {
  const { integrationId } = useIntegrationSlot();
  return useMemo(
    () => ({
      get(name) {
        const key = extensionStorageKey(integrationId, name);
        try {
          return getStorage().getString(key);
        } catch {
          return null;
        }
      },
      set(name, value) {
        const key = extensionStorageKey(integrationId, name);
        try {
          getStorage().setString(key, value);
        } catch {
          // Refused storage: the value lasts as long as the integration holds it.
        }
      },
      remove(name) {
        const key = extensionStorageKey(integrationId, name);
        try {
          getStorage().remove(key);
        } catch {
          // Refused storage holds nothing of ours to remove.
        }
      },
    }),
    [integrationId],
  );
}
