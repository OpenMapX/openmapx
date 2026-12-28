import { configureStorage, directionsQueryKey, getStorage, useSettingsStore } from "@openmapx/core";
import { describe, expect, it, vi } from "vitest";
import { scopeRecentDestinations, scopeRecentHistory } from "@/stores/recentSearchStore";
import { isRecentMapDataCacheEnabled, isRecentMapDataQueryKey } from "./recentMapDataCache";
import { localStorageAdapter } from "./storage";

describe("isRecentMapDataQueryKey", () => {
  for (const root of ["place", "weather", "isochrone", "geocode"]) {
    it(`excludes unqualified ${root} from persistence`, () => {
      expect(isRecentMapDataQueryKey([root, "fixture"])).toBe(false);
    });
  }

  it("rejects the position of somebody who shares their arrival", () => {
    expect(isRecentMapDataQueryKey(["shared-trip", "token"])).toBe(false);
  });

  it("rejects personal timeline days from persisted query storage", () => {
    expect(isRecentMapDataQueryKey(["personalTimeline", "day", "2026-08-09"])).toBe(false);
  });
});

it("never persists unqualified route responses", () => {
  for (const mode of ["driving", "motorcycle", "cycling", "walking"] as const) {
    for (const avoidClosures of [true, false]) {
      const key = directionsQueryKey({
        waypoints: [
          [1, 2],
          [3, 4],
        ],
        mode,
        lang: "en",
        avoidClosures,
      });
      expect(isRecentMapDataQueryKey(key)).toBe(false);
    }
  }
  expect(isRecentMapDataQueryKey(["route", "legacy"])).toBe(false);
});

it.each(["getter", "method"])("defaults startup reads when the storage %s throws", (kind) => {
  const previous = getStorage();
  const deny = () => {
    throw new DOMException("blocked", "SecurityError");
  };
  configureStorage(localStorageAdapter);
  try {
    if (kind === "getter") vi.spyOn(window, "localStorage", "get").mockImplementation(deny);
    else {
      vi.spyOn(Storage.prototype, "getItem").mockImplementation(deny);
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(deny);
    }
    expect(() => useSettingsStore.getState().hydrate()).not.toThrow();
    expect(isRecentMapDataCacheEnabled()).toBe(false);
    expect(() => scopeRecentHistory("a")).not.toThrow();
    expect(scopeRecentDestinations("a")).toEqual([]);
    expect(() => localStorageAdapter.setString("garage", "data")).toThrow("blocked");
  } finally {
    vi.restoreAllMocks();
    configureStorage(previous);
  }
});
