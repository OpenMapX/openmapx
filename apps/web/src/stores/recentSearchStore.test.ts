import { configureStorage, type StorageAdapter, useSettingsStore } from "@openmapx/core";
import { beforeEach, describe, expect, it } from "vitest";
import {
  scopeRecentHistory,
  subscribeRecentSearchStorage,
  useRecentSearchStore,
} from "./recentSearchStore";

function memoryStorage(): StorageAdapter {
  const values = new Map<string, string>();
  return {
    getString: (key) => values.get(key) ?? null,
    setString: (key, value) => {
      values.set(key, value);
    },
    remove: (key) => {
      values.delete(key);
    },
  };
}

let storage: StorageAdapter;

beforeEach(() => {
  storage = memoryStorage();
  configureStorage(storage);
  scopeRecentHistory("a");
  useSettingsStore.getState().hydrate();
  useRecentSearchStore.getState().clear();
});

describe("useRecentSearchStore", () => {
  it("hydrates saved queries in newest-first order", () => {
    storage.setString("openmapx:search:recent-searches", '["Berlin","Paris"]');
    useRecentSearchStore.getState().hydrate();
    expect(useRecentSearchStore.getState().entries).toEqual(["Berlin", "Paris"]);
  });

  it("trims queries, deduplicates without case, and keeps only the newest ten", () => {
    const { add } = useRecentSearchStore.getState();
    for (let n = 0; n < 11; n++) add(`City ${n}`);
    add("  CITY 5  ");
    add("   ");

    expect(useRecentSearchStore.getState().entries).toEqual([
      "CITY 5",
      "City 10",
      "City 9",
      "City 8",
      "City 7",
      "City 6",
      "City 4",
      "City 3",
      "City 2",
      "City 1",
    ]);
    expect(JSON.parse(storage.getString("openmapx:search:recent-searches") ?? "null")).toEqual(
      useRecentSearchStore.getState().entries,
    );
  });

  it("clear removes saved and visible history", () => {
    useRecentSearchStore.getState().add("Berlin");
    useRecentSearchStore.getState().clear();
    expect(useRecentSearchStore.getState().entries).toEqual([]);
    expect(storage.getString("openmapx:search:recent-searches")).toBeNull();
  });

  it("disabling clears history, blocks writes, and re-enabling starts empty", () => {
    useRecentSearchStore.getState().add("Berlin");
    useSettingsStore.getState().setSearchHistoryEnabled(false);

    expect(useRecentSearchStore.getState().entries).toEqual([]);
    expect(storage.getString("openmapx:search:recent-searches")).toBeNull();
    useRecentSearchStore.getState().add("Paris");
    storage.setString("openmapx:search:recent-searches", '["Old query"]');
    useRecentSearchStore.getState().hydrate();
    expect(useRecentSearchStore.getState().entries).toEqual([]);
    expect(storage.getString("openmapx:search:recent-searches")).toBeNull();

    useSettingsStore.getState().setSearchHistoryEnabled(true);
    expect(useRecentSearchStore.getState().entries).toEqual([]);
    useRecentSearchStore.getState().add("Rome");
    expect(useRecentSearchStore.getState().entries).toEqual(["Rome"]);
  });

  it("does not write when another tab has disabled history", () => {
    useRecentSearchStore.getState().add("Berlin");
    storage.setString("openmapx:search:history-enabled", "false");

    useRecentSearchStore.getState().add("Paris");

    expect(useRecentSearchStore.getState().entries).toEqual([]);
    expect(storage.getString("openmapx:search:recent-searches")).toBeNull();
  });

  it("updates visible history when another tab disables it", () => {
    useRecentSearchStore.getState().add("Berlin");
    const unsubscribe = subscribeRecentSearchStorage();
    try {
      storage.setString("openmapx:search:history-enabled", "false");
      storage.remove("openmapx:search:recent-searches");
      window.dispatchEvent(new StorageEvent("storage", { key: "openmapx:search:history-enabled" }));

      expect(useSettingsStore.getState().searchHistoryEnabled).toBe(false);
      expect(useRecentSearchStore.getState().entries).toEqual([]);
    } finally {
      unsubscribe();
    }
  });

  it("drops malformed saved data", () => {
    storage.setString("openmapx:search:recent-searches", "{broken");
    useRecentSearchStore.getState().hydrate();
    expect(useRecentSearchStore.getState().entries).toEqual([]);
  });
});

it("waits for the owner before hydrating and ignores another tab's history", () => {
  const history = useRecentSearchStore.getState();
  history.add("Private studio");
  scopeRecentHistory(undefined);
  history.hydrate();
  expect(useRecentSearchStore.getState().entries).toEqual([]);
  scopeRecentHistory("a");
  expect(useRecentSearchStore.getState().entries).toEqual(["Private studio"]);

  const unsubscribe = subscribeRecentSearchStorage();
  try {
    storage.setString("openmapx:search:recent-destinations-account", '"b"');
    storage.setString("openmapx:search:recent-searches", '["Other studio"]');
    window.dispatchEvent(new StorageEvent("storage", { key: "openmapx:search:recent-searches" }));
    expect(useRecentSearchStore.getState().entries).toEqual([]);
    history.add("New search");
    expect(storage.getString("openmapx:search:recent-searches")).toBe('["Other studio"]');
  } finally {
    unsubscribe();
  }
});

it.each([
  ["a", null],
  [null, "a"],
  ["a", "b"],
])("drops both histories when %s changes to %s", (owner, next) => {
  scopeRecentHistory(owner);
  const history = useRecentSearchStore.getState();
  history.add("Studio");
  history.addDestination({ id: "studio", label: "Studio", coordinates: [6, 51] });
  expect(useRecentSearchStore.getState().destinations).toHaveLength(1);
  scopeRecentHistory(next);
  expect(useRecentSearchStore.getState()).toMatchObject({ entries: [], destinations: [] });
  expect(storage.getString("openmapx:search:recent-searches")).toBeNull();
  expect(storage.getString("openmapx:search:recent-destinations")).toBeNull();
});
