"use client";

import {
  EXTENSION_STORAGE_PREFIX,
  INDEXED_DB_DATABASES,
  integrationDatabaseName,
} from "@openmapx/core";
import type { QueryClient } from "@tanstack/react-query";
import { idbClear } from "./idbStore";
import { readIntegrationStorageOwners } from "./integrationStorageOwners";
import { createOfflinePackageStorage } from "./offlineAreas";
import { isAppShellCacheName } from "./swCaches";

interface CacheStorageCleanup {
  keys(): Promise<string[]>;
  delete(name: string): Promise<boolean>;
}

interface AccountDeletionCleanupOptions {
  queryClient: Pick<QueryClient, "clear">;
  cacheStorage?: CacheStorageCleanup;
  clearIdb?: () => Promise<void>;
  clearOfflinePackages?: () => Promise<void>;
  clearCrowdIdentity?: () => Promise<void>;
  /**
   * The registered integrations, whose databases are deleted by name together
   * with those of every integration this browser's storage index names.
   */
  integrationIds?: readonly string[];
  clearExtensionDatabases?: () => Promise<void>;
}

/** How long a delete may stay blocked by another open connection before it counts as failed. */
const BLOCKED_DELETE_TIMEOUT_MS = 5_000;

function browserIndexedDb(): IDBFactory | undefined {
  return typeof indexedDB === "undefined" ? undefined : indexedDB;
}

/**
 * Delete the crowd-report signing identity together with its database. Every
 * store closes its connection when asked, so a blocked delete normally goes
 * through within moments. One still blocked after the timeout is a failure:
 * the request stays queued and completes once the last connection closes,
 * but the identity is not gone yet.
 */
export function deleteCrowdIdentity(
  factory: IDBFactory | undefined = browserIndexedDb(),
  blockedTimeoutMs = BLOCKED_DELETE_TIMEOUT_MS,
): Promise<void> {
  if (!factory) return Promise.resolve();
  return deleteDatabase(factory, INDEXED_DB_DATABASES.crowd, blockedTimeoutMs);
}

/**
 * Delete every integration's own database: the one named for each id given,
 * whether or not it exists, and every other database under the extension
 * prefix that the browser can list, which covers integrations removed since.
 * `databases()` is missing in some browsers and may refuse; the named ones
 * are deleted either way.
 */
export async function deleteExtensionDatabases(
  integrationIds: readonly string[],
  factory: IDBFactory | undefined = browserIndexedDb(),
  blockedTimeoutMs = BLOCKED_DELETE_TIMEOUT_MS,
): Promise<void> {
  if (!factory) return;
  // An id that is not a component id cannot own a database; it must not stop the others.
  const names = new Set(
    integrationIds.flatMap((id) => {
      try {
        return [integrationDatabaseName(id)];
      } catch {
        return [];
      }
    }),
  );
  if (typeof factory.databases === "function") {
    try {
      for (const { name } of await factory.databases()) {
        if (name?.startsWith(EXTENSION_STORAGE_PREFIX)) names.add(name);
      }
    } catch {
      // Listing is a convenience; the named databases below still go.
    }
  }
  const results = await Promise.allSettled(
    [...names].map((name) => deleteDatabase(factory, name, blockedTimeoutMs)),
  );
  const failed = results.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
}

function deleteDatabase(
  factory: IDBFactory,
  name: string,
  blockedTimeoutMs: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const request = factory.deleteDatabase(name);
    request.onsuccess = () => {
      clearTimeout(timer);
      resolve();
    };
    request.onerror = () => {
      clearTimeout(timer);
      reject(request.error ?? new Error("IndexedDB delete failed"));
    };
    request.onblocked = () => {
      timer ??= setTimeout(
        () => reject(new Error("IndexedDB delete is blocked by an open connection")),
        blockedTimeoutMs,
      );
    };
  });
}

async function removeOfflinePackages(): Promise<void> {
  const storage = createOfflinePackageStorage();
  const packages = await storage.list();
  await Promise.all(packages.map((record) => storage.delete(record.id)));
}

/** Clear account-related browser state after the server confirms deletion. */
export async function clearPrivateDeviceData(options: AccountDeletionCleanupOptions): Promise<{
  failures: number;
}> {
  let failures = 0;
  try {
    options.queryClient.clear();
  } catch {
    failures += 1;
  }
  // Read before local storage is cleared below: the index names integrations
  // that kept storage here but are not registered now.
  const integrationIds = [...(options.integrationIds ?? []), ...readIntegrationStorageOwners()];
  if (typeof window !== "undefined") {
    try {
      window.localStorage.clear();
    } catch {
      failures += 1;
    }
    try {
      window.sessionStorage.clear();
    } catch {
      failures += 1;
    }
  }

  const cacheStorage = options.cacheStorage ?? (typeof caches === "undefined" ? undefined : caches);
  const tasks: Array<Promise<unknown>> = [
    (options.clearIdb ?? idbClear)(),
    (options.clearOfflinePackages ?? removeOfflinePackages)(),
    (options.clearCrowdIdentity ?? deleteCrowdIdentity)(),
    (options.clearExtensionDatabases ?? (() => deleteExtensionDatabases(integrationIds)))(),
  ];
  if (cacheStorage) {
    // Keep only the worker's public app-shell precache: it holds no personal
    // data and is written only when a worker installs, so deleting it would
    // leave offline navigations without the offline page until the next deploy.
    tasks.push(
      cacheStorage
        .keys()
        .then((names) =>
          Promise.all(
            names
              .filter((name) => !isAppShellCacheName(name))
              .map((name) => cacheStorage.delete(name)),
          ),
        ),
    );
  }
  const results = await Promise.allSettled(tasks);
  failures += results.filter((result) => result.status === "rejected").length;
  return { failures };
}
