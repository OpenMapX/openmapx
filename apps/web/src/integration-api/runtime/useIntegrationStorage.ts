"use client";

import {
  integrationDatabaseName as databaseNameFor,
  extensionStorageKey,
  getStorage,
} from "@openmapx/core";
import { useEffect, useMemo } from "react";
import { useIntegrationSlot } from "@/extension-runtime/slotContext";
import { recordIntegrationStorageOwner } from "@/lib/integrationStorageOwners";

/**
 * `openmapx:ext:<id>`: the one IndexedDB database of an integration. The
 * database is per browser, like the rest of an integration's storage, and
 * deleted when the account is deleted in this browser. Close the connection
 * on `versionchange`; an open connection blocks that deletion. Asking for the
 * name notes the integration on this device, so account deletion finds its
 * database even after the integration is disabled or removed.
 */
export function integrationDatabaseName(integrationId: string): string {
  const name = databaseNameFor(integrationId);
  recordIntegrationStorageOwner(integrationId);
  return name;
}

/**
 * Small values an integration keeps in this browser, under its own key
 * prefix. Storage is per browser, not per account: every account that signs
 * in here shares it, and it is kept across sign-out. It is cleared when an
 * account is deleted in this browser.
 */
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
  useEffect(() => recordIntegrationStorageOwner(integrationId), [integrationId]);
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
