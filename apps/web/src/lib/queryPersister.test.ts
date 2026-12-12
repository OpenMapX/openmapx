import "fake-indexeddb/auto";
import { STORAGE_KEYS } from "@openmapx/core";
import { CACHE_STORAGE_NAMES } from "@openmapx/core/storage-keys";
import type { PersistedClient } from "@tanstack/react-query-persist-client";
import { CacheExpiration } from "serwist";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearPrivateDeviceData } from "./accountDeletionCleanup";
import { idbDelete, idbSet } from "./idbStore";
import { createIdbPersister } from "./queryPersister";
import {
  clearRecentMapDataCache,
  QUERY_CACHE_BUSTER,
  RECENT_MAP_DATA_CACHE_ENABLED_KEY,
  setRecentMapDataCacheEnabled,
} from "./recentMapDataCache";

const getMock = vi.hoisted(() => vi.fn());
vi.mock("./idbStore", () => ({
  idbDelete: vi.fn(async () => {}),
  idbGet: getMock,
  idbSet: vi.fn(async () => {}),
}));
const snapshot: PersistedClient = {
  timestamp: Date.now(),
  buster: QUERY_CACHE_BUSTER,
  clientState: { queries: [], mutations: [] },
};
beforeEach(() => {
  vi.clearAllMocks();
  getMock.mockReset();
  localStorage.setItem(RECENT_MAP_DATA_CACHE_ENABLED_KEY, "true");
});
afterEach(() => {
  localStorage.clear();
});

describe("IndexedDB query storage", () => {
  it("writes the already-coalesced snapshot without a second pending timer", async () => {
    const persister = createIdbPersister("test-cache");
    await persister.persistClient(snapshot);
    expect(idbSet).toHaveBeenCalledWith("test-cache", snapshot, expect.any(Function));
  });
  it("does not read or write while opted out", async () => {
    localStorage.removeItem(RECENT_MAP_DATA_CACHE_ENABLED_KEY);
    const persister = createIdbPersister("test-cache");
    await persister.persistClient(snapshot);
    expect(await persister.restoreClient()).toBeUndefined();
    expect(idbSet).not.toHaveBeenCalled();
    expect(getMock).not.toHaveBeenCalled();
  });
  it.each(["opt-out", "clear", "remove"])("rejects a late restore after %s", async (reason) => {
    let release!: (client: PersistedClient) => void;
    getMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const persister = createIdbPersister("test-cache");
    const restore = persister.restoreClient();
    if (reason === "opt-out") await setRecentMapDataCacheEnabled(false);
    if (reason === "clear") await clearRecentMapDataCache();
    if (reason === "remove") await persister.removeClient();
    release(snapshot);
    expect(await restore).toBeUndefined();
  });
  it("restores the opted-in stored cache and supports explicit removal", async () => {
    getMock.mockResolvedValue(snapshot);
    const persister = createIdbPersister("test-cache");
    expect(await persister.restoreClient()).toEqual(snapshot);
    await persister.removeClient();
    expect(idbDelete).toHaveBeenCalledWith("test-cache");
  });

  it("rejects a deferred snapshot after another tab opts out and back in during restore", async () => {
    let release!: (client: PersistedClient) => void;
    getMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const restore = createIdbPersister("test-cache").restoreClient();
    localStorage.removeItem(RECENT_MAP_DATA_CACHE_ENABLED_KEY);
    window.dispatchEvent(new StorageEvent("storage", { key: RECENT_MAP_DATA_CACHE_ENABLED_KEY }));
    localStorage.setItem(RECENT_MAP_DATA_CACHE_ENABLED_KEY, "true");
    window.dispatchEvent(new StorageEvent("storage", { key: RECENT_MAP_DATA_CACHE_ENABLED_KEY }));
    release(snapshot);
    expect(await restore).toBeUndefined();
  });
});

it("waits for the worker to acknowledge an explicit clear while enabled", async () => {
  const postMessage = vi.fn();
  const previous = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
  Object.defineProperty(navigator, "serviceWorker", {
    value: { controller: { postMessage } },
    configurable: true,
  });
  try {
    const finished = vi.fn();
    const clearing = clearRecentMapDataCache().then(finished);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ enabled: true, clear: true }),
      expect.any(Array),
    );
    expect(finished).not.toHaveBeenCalled();
    postMessage.mock.calls[0]?.[1][0].postMessage({ ok: true });
    await clearing;
    expect(finished).toHaveBeenCalledOnce();
  } finally {
    if (previous) Object.defineProperty(navigator, "serviceWorker", previous);
    else Reflect.deleteProperty(navigator, "serviceWorker");
  }
});

it("delivers consent when the first worker becomes ready and ignores superseded consent", async () => {
  const postMessage = vi.fn();
  const previous = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
  let activate!: (value: unknown) => void;
  const ready = new Promise((resolve) => {
    activate = resolve;
  });
  Object.defineProperty(navigator, "serviceWorker", {
    value: { controller: null, getRegistration: async () => undefined, ready },
    configurable: true,
  });
  try {
    await setRecentMapDataCacheEnabled(true);
    await setRecentMapDataCacheEnabled(false);
    await setRecentMapDataCacheEnabled(true);
    activate({ active: { postMessage } });
    await ready;
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ enabled: true }));
  } finally {
    if (previous) Object.defineProperty(navigator, "serviceWorker", previous);
    else Reflect.deleteProperty(navigator, "serviceWorker");
  }
});

it("allows enabling and clearing when worker registration is blocked", async () => {
  const previous = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
  const getRegistration = vi.fn().mockRejectedValue(new DOMException("blocked", "SecurityError"));
  Object.defineProperty(navigator, "serviceWorker", {
    value: { controller: null, getRegistration, ready: new Promise(() => {}) },
    configurable: true,
  });
  try {
    localStorage.removeItem(RECENT_MAP_DATA_CACHE_ENABLED_KEY);
    await setRecentMapDataCacheEnabled(true);
    expect(localStorage.getItem(RECENT_MAP_DATA_CACHE_ENABLED_KEY)).toBe("true");
    await clearRecentMapDataCache();
    expect(idbDelete).toHaveBeenCalledOnce();
    expect(getRegistration).toHaveBeenCalledTimes(2);
  } finally {
    if (previous) Object.defineProperty(navigator, "serviceWorker", previous);
    else Reflect.deleteProperty(navigator, "serviceWorker");
  }
});

it("rejects a stored snapshot from before another tab cleared data", async () => {
  const persister = createIdbPersister("test-cache");
  await persister.persistClient(snapshot);
  getMock.mockResolvedValue(vi.mocked(idbSet).mock.calls[0]?.[1]);
  localStorage.setItem(STORAGE_KEYS.recentMapDataGeneration.key, "new");
  expect(vi.mocked(idbSet).mock.calls[0]?.[2]?.()).toBe(false);
  expect(await persister.restoreClient()).toBeUndefined();
});

it.each(["clear", "delete account"])(
  "removes expiration URLs without an active worker on %s",
  async (action) => {
    const previous = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
    Object.defineProperty(navigator, "serviceWorker", {
      value: {
        controller: null,
        getRegistration: vi.fn().mockRejectedValue(new DOMException("blocked", "SecurityError")),
        ready: new Promise(() => {}),
      },
      configurable: true,
    });
    try {
      const metadata = new CacheExpiration(CACHE_STORAGE_NAMES.apiGeodata, { maxAgeSeconds: 3600 });
      const url = "https://example.test/geocode?q=private";
      const unrelated = new CacheExpiration(CACHE_STORAGE_NAMES.mapTiles, { maxAgeSeconds: 3600 });
      await unrelated.updateTimestamp(url);
      await metadata.updateTimestamp(url);
      expect(await metadata.isURLExpired(url)).toBe(false);
      if (action === "clear") await clearRecentMapDataCache();
      else
        expect(
          await clearPrivateDeviceData({
            queryClient: { clear: vi.fn() },
            clearIdb: async () => {},
            clearOfflinePackages: async () => {},
            clearExtensionDatabases: async () => {},
          }),
        ).toEqual({ failures: 0 });
      expect(await metadata.isURLExpired(url)).toBe(true);
      expect(await unrelated.isURLExpired(url)).toBe(false);
    } finally {
      if (previous) Object.defineProperty(navigator, "serviceWorker", previous);
      else Reflect.deleteProperty(navigator, "serviceWorker");
    }
  },
);
