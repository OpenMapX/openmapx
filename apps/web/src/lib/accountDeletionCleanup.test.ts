// @vitest-environment jsdom

import { configureStorage, INDEXED_DB_DATABASES, STORAGE_KEYS } from "@openmapx/core";
import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it, vi } from "vitest";
import {
  clearPrivateDeviceData,
  deleteCrowdIdentity,
  deleteExtensionDatabases,
} from "./accountDeletionCleanup";
import { recordIntegrationStorageOwner } from "./integrationStorageOwners";
import { localStorageAdapter } from "./storage";

describe("clearPrivateDeviceData", () => {
  it("clears query state, browser stores, private caches, IndexedDB data, and offline packages", async () => {
    localStorage.setItem("openmapx-private", "value");
    sessionStorage.setItem("openmapx-session", "value");
    const deletedCaches: string[] = [];
    let idbClears = 0;
    let offlineClears = 0;
    let crowdClears = 0;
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
      clearCrowdIdentity: async () => {
        crowdClears += 1;
      },
    });

    expect(queryClient.clear).toHaveBeenCalledTimes(1);
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
    expect(deletedCaches).toEqual(["openmapx:api-geodata"]);
    expect(idbClears).toBe(1);
    expect(offlineClears).toBe(1);
    expect(crowdClears).toBe(1);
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
  const factory = {
    deleted,
    deleteDatabase(name: string) {
      deleted.push(name);
      const request = {} as IDBOpenDBRequest;
      queueMicrotask(() => request.onsuccess?.call(request, new Event("success")));
      return request;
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
      clearCrowdIdentity: async () => {},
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
        clearCrowdIdentity: async () => {},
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
        clearCrowdIdentity: async () => {},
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

describe("deleteCrowdIdentity", () => {
  function openCrowdDatabase(factory: IDBFactory): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const request = factory.open(INDEXED_DB_DATABASES.crowd, 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  it("deletes the database when the open connection closes on request", async () => {
    const factory = new IDBFactory();
    const db = await openCrowdDatabase(factory);
    db.onversionchange = () => db.close();

    await expect(deleteCrowdIdentity(factory, 50)).resolves.toBeUndefined();
    expect((await factory.databases()).map((d) => d.name)).not.toContain(
      INDEXED_DB_DATABASES.crowd,
    );
  });

  it("fails instead of reporting success while a connection still blocks the delete", async () => {
    const factory = new IDBFactory();
    const db = await openCrowdDatabase(factory);

    await expect(deleteCrowdIdentity(factory, 20)).rejects.toThrow(/blocked/);
    db.close();
  });
});
