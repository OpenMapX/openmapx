// @vitest-environment jsdom

import "fake-indexeddb/auto";
import { CACHE_STORAGE_NAMES, configureStorage, STORAGE_KEYS } from "@openmapx/core";
import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { describe, expect, it, vi } from "vitest";
import { clearPrivateDeviceData, deleteExtensionDatabases } from "./accountDeletionCleanup";
import { recordIntegrationStorageOwner } from "./integrationStorageOwners";
import { localStorageAdapter } from "./storage";

describe("clearPrivateDeviceData", () => {
  it("clears query state, browser stores, private caches, IndexedDB data, and offline packages", async () => {
    localStorage.setItem("openmapx-private", "value");
    sessionStorage.setItem("openmapx-session", "value");
    const deletedCaches: string[] = [];
    let idbClears = 0;
    let offlineClears = 0;
    const clearIdb = async () => {
      idbClears += 1;
    };
    const clearOfflinePackages = async () => {
      offlineClears += 1;
    };
    const queryClient = { clear: vi.fn() };

    await clearPrivateDeviceData({
      queryClient,
      cacheStorage: {
        keys: async () => ["openmapx:app-shell-v1", "openmapx:api-geodata"],
        delete: async (name: string) => {
          deletedCaches.push(name);
          return true;
        },
      },
      clearIdb,
      clearOfflinePackages,
    });

    expect(queryClient.clear).toHaveBeenCalledTimes(1);
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
    expect(deletedCaches).toEqual(["openmapx:api-geodata"]);
    expect(idbClears).toBe(1);
    expect(offlineClears).toBe(1);
  });

  it("keeps the worker's app-shell precache and deletes every runtime cache", async () => {
    const runtimeCaches = [
      "openmapx:style-assets-build-a",
      "openmapx:static-assets",
      "openmapx:maplibre-runtimes",
      "openmapx:api-geodata",
      "openmapx:api-category-search",
      "openmapx:api-autocomplete",
      "openmapx:api-weather",
      "openmapx:api-photos",
      "openmapx:map-tiles",
      "openmapx:street-level-imagery-tiles",
      "openmapx:vector-tiles",
      "openmapx:offline-package-glyphs-v1",
      "openmapx:preferences",
      "others",
      "cross-origin",
      "next-data",
    ];
    const deletedCaches: string[] = [];

    const result = await clearPrivateDeviceData({
      queryClient: { clear: vi.fn() },
      cacheStorage: {
        keys: async () => [
          "openmapx:app-shell-build-a",
          "openmapx:app-shell-build-b",
          ...runtimeCaches,
        ],
        delete: async (name: string) => {
          deletedCaches.push(name);
          return true;
        },
      },
      clearIdb: async () => {},
      clearOfflinePackages: async () => {},
    });

    expect(deletedCaches).toEqual(runtimeCaches);
    expect(result.failures).toBe(0);
  });

  it("reports best-effort cleanup failures without misreporting server deletion as failed", async () => {
    const result = await clearPrivateDeviceData({
      queryClient: {
        clear: () => {
          throw new Error("query cleanup failed");
        },
      },
      cacheStorage: {
        keys: async () => {
          throw new Error("cache cleanup failed");
        },
        delete: async () => false,
      },
      clearIdb: async () => {
        throw new Error("idb cleanup failed");
      },
      clearOfflinePackages: async () => {
        throw new Error("offline cleanup failed");
      },
    });

    expect(result.failures).toBe(4);
  });
});

/** Records each delete and lists the given databases, when it can list at all. */
function fakeFactory({ databases }: { databases: { name: string }[] | undefined }) {
  const deleted: string[] = [];
  const backing = new IDBFactory();
  const factory = {
    open: backing.open.bind(backing),
    deleted,
    deleteDatabase(name: string) {
      // Serwist removes its legacy per-cache database during schema creation.
      if (name !== CACHE_STORAGE_NAMES.apiGeodata) deleted.push(name);
      return backing.deleteDatabase(name);
    },
    ...(databases ? { databases: async () => databases } : {}),
  };
  return factory as unknown as IDBFactory & { deleted: string[] };
}

describe("deleteExtensionDatabases", () => {
  it("deletes the database of every integration and every listed extension database", async () => {
    const factory = fakeFactory({
      databases: [{ name: "openmapx:ext:gone" }, { name: "openmapx:key-value" }],
    });
    await deleteExtensionDatabases(["acme"], factory, 50);
    expect(factory.deleted).toEqual(
      expect.arrayContaining(["openmapx:ext:acme", "openmapx:ext:gone"]),
    );
    expect(factory.deleted).not.toContain("openmapx:key-value");
  });

  it("still deletes the databases named by convention without databases()", async () => {
    const factory = fakeFactory({ databases: undefined });
    await deleteExtensionDatabases(["acme"], factory, 50);
    expect(factory.deleted).toEqual(["openmapx:ext:acme"]);
  });

  it("deletes a database once when it is both registered and listed", async () => {
    const factory = fakeFactory({ databases: [{ name: "openmapx:ext:acme" }] });
    await deleteExtensionDatabases(["acme"], factory, 50);
    expect(factory.deleted).toEqual(["openmapx:ext:acme"]);
  });

  it("still deletes the registered databases when listing fails", async () => {
    const factory = Object.assign(fakeFactory({ databases: undefined }), {
      databases: async () => {
        throw new Error("listing refused");
      },
    });
    await deleteExtensionDatabases(["acme"], factory, 50);
    expect(factory.deleted).toEqual(["openmapx:ext:acme"]);
  });

  it("counts a blocked extension database as a failure", async () => {
    const factory = new IDBFactory();
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open("openmapx:ext:acme", 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const result = await clearPrivateDeviceData({
      queryClient: { clear: vi.fn() },
      cacheStorage: { keys: async () => [], delete: async () => true },
      clearIdb: async () => {},
      clearOfflinePackages: async () => {},
      clearExtensionDatabases: () => deleteExtensionDatabases(["acme"], factory, 20),
    });
    expect(result.failures).toBe(1);
    db.close();
  });

  it("passes the registered integration ids to the default cleanup", async () => {
    const factory = fakeFactory({ databases: undefined });
    vi.stubGlobal("indexedDB", factory);
    try {
      await clearPrivateDeviceData({
        queryClient: { clear: vi.fn() },
        cacheStorage: { keys: async () => [], delete: async () => true },
        clearIdb: async () => {},
        clearOfflinePackages: async () => {},
        integrationIds: ["acme", "other"],
      });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(factory.deleted).toEqual(["openmapx:ext:acme", "openmapx:ext:other"]);
  });

  it("deletes the databases of integrations that used storage here but are not registered now", async () => {
    configureStorage(localStorageAdapter);
    recordIntegrationStorageOwner("disabled");
    recordIntegrationStorageOwner("acme");
    const factory = fakeFactory({ databases: undefined });
    vi.stubGlobal("indexedDB", factory);
    try {
      const result = await clearPrivateDeviceData({
        queryClient: { clear: vi.fn() },
        cacheStorage: { keys: async () => [], delete: async () => true },
        clearIdb: async () => {},
        clearOfflinePackages: async () => {},
        integrationIds: ["acme"],
      });
      expect(result.failures).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
    expect([...factory.deleted].sort()).toEqual(["openmapx:ext:acme", "openmapx:ext:disabled"]);
    expect(localStorage.getItem(STORAGE_KEYS.integrationStorageOwners.key)).toBeNull();
  });
});

it("waits for worker disable and counts refusal even when local storage fails", async ({
  onTestFinished,
}) => {
  const postMessage = vi.fn((_message: unknown, ports: MessagePort[]) =>
    ports[0]?.postMessage({ ok: false }),
  );
  const previous = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
  Object.defineProperty(navigator, "serviceWorker", {
    value: { controller: { postMessage } },
    configurable: true,
  });
  const clear = vi.spyOn(Storage.prototype, "clear").mockImplementationOnce(() => {
    throw new DOMException("blocked", "SecurityError");
  });
  onTestFinished(() => {
    clear.mockRestore();
    if (previous) Object.defineProperty(navigator, "serviceWorker", previous);
    else Reflect.deleteProperty(navigator, "serviceWorker");
  });
  const result = await clearPrivateDeviceData({
    queryClient: { clear: vi.fn() },
    clearIdb: async () => {},
    clearOfflinePackages: async () => {},
    clearExtensionDatabases: async () => {},
  });
  expect(postMessage).toHaveBeenCalledWith(
    { type: "SET_RECENT_MAP_DATA_CACHE_ENABLED", enabled: false, clear: true },
    expect.any(Array),
  );
  expect(result.failures).toBe(2);
});

it("counts an aborted saved mirror clear through the default adapter", async ({
  onTestFinished,
}) => {
  const factory = new IDBFactory();
  vi.stubGlobal("indexedDB", factory);
  const original = IDBObjectStore.prototype.clear;
  const clear = vi.spyOn(IDBObjectStore.prototype, "clear").mockImplementation(function (
    this: IDBObjectStore,
  ) {
    const request = original.call(this);
    this.transaction.abort();
    return request;
  });
  onTestFinished(() => {
    clear.mockRestore();
    vi.unstubAllGlobals();
  });
  const result = await clearPrivateDeviceData({
    queryClient: { clear: vi.fn() },
    clearOfflinePackages: async () => {},
    clearExtensionDatabases: async () => {},
  });
  expect(clear).toHaveBeenCalledOnce();
  expect(result.failures).toBe(1);
});
