"use client";

/**
 * Tiny IndexedDB key-value store. localStorage tops out around 5–10 MB and is
 * shared across the whole app; IndexedDB gives offline datasets (the persisted
 * query cache, the saved-places mirror, the names in offline areas) far more
 * headroom and stores structured values without JSON round-trips. One database,
 * one object store, string keys → arbitrary structured-cloneable values.
 */

import { INDEXED_DB_DATABASES } from "@openmapx/core/storage-keys";
import { sharedDatabase } from "./idbConnection";

const DB_NAME = INDEXED_DB_DATABASES.keyValue;
const STORE = "kv";
const DB_VERSION = 1;

const openDb = sharedDatabase(DB_NAME, DB_VERSION, (db) => {
  if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
});

function withStore<T>(
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const req = fn(tx.objectStore(STORE));
        tx.oncomplete = () => resolve(req.result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      }),
  );
}

export function idbSupported(): boolean {
  return typeof indexedDB !== "undefined";
}

export async function idbGet<T = unknown>(key: string): Promise<T | undefined> {
  if (!idbSupported()) return undefined;
  try {
    return (await withStore<T>("readonly", (s) => s.get(key))) ?? undefined;
  } catch {
    return undefined;
  }
}

export async function idbSet(key: string, value: unknown, current?: () => boolean): Promise<void> {
  if (!idbSupported()) return;
  try {
    await withStore("readwrite", (s) => {
      // Check after opening the transaction so a delayed writer cannot replace a newer snapshot.
      if (current && !current()) throw new Error("Stale write");
      return s.put(value as never, key);
    });
  } catch {
    // best-effort — quota errors etc. must never break the caller
  }
}

export async function idbDelete(key: string): Promise<void> {
  if (!idbSupported()) return;
  try {
    await withStore("readwrite", (s) => s.delete(key));
  } catch {
    // best-effort
  }
}

/** The keys that start with `prefix`. */
export async function idbKeys(prefix: string): Promise<string[]> {
  if (!idbSupported()) return [];
  try {
    const range = IDBKeyRange.bound(prefix, `${prefix}\uffff`);
    return (await withStore("readonly", (s) => s.getAllKeys(range))) as string[];
  } catch {
    return [];
  }
}

/** Explicit account deletion must report a failed transaction to the user. */
export async function idbClear(): Promise<void> {
  if (!idbSupported()) return;
  await withStore("readwrite", (store) => store.clear());
}
