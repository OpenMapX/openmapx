import { afterEach, assert, describe, expect, it, vi } from "vitest";
import type { CacheClient } from "../src/cache.js";
import { SharedMobilityDetailStore } from "../src/detail-store.js";
import { createMotisRentalId } from "../src/motis-rentals.js";
import type { SharedMobilityStation, SharedMobilityVehicle } from "../src/types/shared-mobility.js";

function sharedCache() {
  const values = new Map<string, unknown>();
  const writes: string[] = [];
  const cache: CacheClient = {
    get: async <T>(key: string) => (values.get(key) as T | undefined) ?? null,
    set: async (key, value) => {
      writes.push(key);
      values.set(key, structuredClone(value));
    },
    del: async (key) => {
      values.delete(key);
    },
    withCache: async (_key, _ttl, load) => load(new AbortController().signal),
  };
  return { cache, writes, values };
}

function pauseNextLookup(cache: CacheClient, prefix: string) {
  let started!: () => void;
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    started = resolve;
  });
  const resumed = new Promise<void>((resolve) => {
    release = resolve;
  });
  const get = cache.get;
  let armed = true;
  cache.get = async <T>(key: string) => {
    const value = structuredClone(await get<T>(key));
    if (armed && key.startsWith(prefix)) {
      armed = false;
      started();
      await resumed;
    }
    return value;
  };
  return { waiting, release };
}

function station(provider: string, nativeId: string): SharedMobilityStation {
  return {
    id: createMotisRentalId("motis-local", provider, "station", nativeId),
    nativeId,
    providerId: createMotisRentalId("motis-local", provider, "provider", provider),
    servingOrigin: "motis-local",
    name: nativeId,
    coordinates: [13.4, 52.5],
    availableVehicles: 1,
    vehicleTypes: ["bicycle"],
    isActive: true,
    sources: [`mobilitydata:${provider}`],
  };
}

function vehicle(provider: string, nativeId: string): SharedMobilityVehicle {
  return {
    id: createMotisRentalId("motis-local", provider, "vehicle", nativeId),
    nativeId,
    providerId: createMotisRentalId("motis-local", provider, "provider", provider),
    servingOrigin: "motis-local",
    coordinates: [13.4, 52.5],
    formFactor: "bicycle",
    isReserved: false,
    isDisabled: false,
    sources: [`mobilitydata:${provider}`],
  };
}

describe("SharedMobilityDetailStore", () => {
  it("writes one provider snapshot and resolves station and vehicle on a fresh replica", async () => {
    const { cache, writes } = sharedCache();
    const firstReplica = new SharedMobilityDetailStore(cache, 600, 1);
    const items = [station("provider-a", "station-1"), vehicle("provider-a", "vehicle-1")];
    await firstReplica.store(items, cache);

    expect(writes).toHaveLength(1);

    const freshReplica = new SharedMobilityDetailStore(cache, 600, 1);
    expect(await freshReplica.get(items[0]?.id ?? "")).toMatchObject({ nativeId: "station-1" });
    expect(await freshReplica.get(items[1]?.id ?? "")).toMatchObject({ nativeId: "vehicle-1" });
  });

  it("survives L1 eviction while keeping providers isolated", async () => {
    const { cache } = sharedCache();
    const store = new SharedMobilityDetailStore(cache, 600, 1);
    const first = station("provider-a", "same-id");
    const second = station("provider-b", "same-id");
    await store.store([first, second], cache);

    store.clearL1();
    expect(await store.get(first.id)).toMatchObject({ providerId: first.providerId });
    expect(await store.get(second.id)).toMatchObject({ providerId: second.providerId });
  });

  it("resolves a direct-provider detail after process restart", async () => {
    const { cache } = sharedCache();
    const direct: SharedMobilityVehicle = {
      id: "gbfs/operator-a/vehicle-1",
      nativeId: "vehicle-1",
      systemId: "operator-a",
      coordinates: [13.4, 52.5],
      formFactor: "scooter_standing",
      isReserved: false,
      isDisabled: false,
      sources: ["gbfs/operator-a"],
    };
    const writer = new SharedMobilityDetailStore(cache, 600, 1);
    await writer.store([direct], cache);

    const reader = new SharedMobilityDetailStore(cache, 600, 1);
    expect(await reader.get(direct.id)).toEqual(direct);
  });
});

afterEach(() => vi.useRealTimers());
it("a fresh subset acquisition cannot renew unrelated retained item deadlines", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const { cache } = sharedCache();
  const writer = new SharedMobilityDetailStore(cache, 600, 100);
  const first = station("same-provider", "first");
  const second = station("same-provider", "second");
  await writer.store([first], cache);
  vi.setSystemTime(300_000);
  await writer.store([second], cache);
  vi.setSystemTime(700_000);
  const replica = new SharedMobilityDetailStore(cache, 600, 100);
  expect(await replica.get(first.id)).toBeNull();
  expect(await replica.get(second.id)).toEqual(second);
});

describe.each([
  ["inventory", "shared-mobility-detail:v2:"],
  ["enrichment", "shared-mobility-detail:enrichment:v1:"],
])("a paused %s lookup", (_seam, prefix) => {
  it("cannot replace a newer acquisition in this process or a fresh replica", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { cache, writes } = sharedCache();
    const store = new SharedMobilityDetailStore(cache, 600, 100);
    const first = {
      ...station("provider", "one"),
      contributors: [{ sourceId: "first", name: "First" }],
    };
    await store.store([first], cache);
    if (_seam === "inventory") store.clearL1();
    const pause = pauseNextLookup(cache, prefix);
    const pending = store.getRetained(first.id);
    await pause.waiting;
    vi.setSystemTime(100_000);
    const second = {
      ...first,
      availableVehicles: 7,
      contributors: [{ sourceId: "second", name: "Second" }],
    };
    await store.store([second], cache);
    pause.release();
    await pending;

    for (const reader of [store, new SharedMobilityDetailStore(cache, 600, 100)]) {
      const retained = await reader.getRetained(first.id);
      expect(retained).toMatchObject({ item: second, acquiredAt: 100_000, expiresAt: 700_000 });
      assert(retained);
      expect(await reader.updateRetained(retained, second, cache)).toBe(false);
    }
    expect(writes).toHaveLength(2);
    vi.setSystemTime(700_000);
    expect(await store.get(first.id)).toBeNull();
    expect(await new SharedMobilityDetailStore(cache, 600, 100).get(first.id)).toBeNull();
    expect(writes).toHaveLength(2);
  });

  it("cannot repopulate L1 after clear while its shared inventory is removed", async () => {
    const { cache, values, writes } = sharedCache();
    const store = new SharedMobilityDetailStore(cache, 600, 100);
    const first = station("provider", "one");
    await store.store([first], cache);
    if (_seam === "inventory") store.clearL1();
    const pause = pauseNextLookup(cache, prefix);
    const pending = store.getRetained(first.id);
    await pause.waiting;
    store.clearL1();
    values.clear();
    pause.release();
    await pending;
    expect(await store.get(first.id)).toBeNull();
    expect(await new SharedMobilityDetailStore(cache, 600, 100).get(first.id)).toBeNull();
    expect(writes).toHaveLength(1);
  });

  it("cannot retain an acquisition that expires while the lookup is paused", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { cache, writes } = sharedCache();
    const store = new SharedMobilityDetailStore(cache, 600, 100);
    const first = station("provider", "one");
    await store.store([first], cache);
    if (_seam === "inventory") store.clearL1();
    const pause = pauseNextLookup(cache, prefix);
    const pending = store.getRetained(first.id);
    await pause.waiting;
    vi.setSystemTime(600_000);
    pause.release();
    expect(await pending).toBeNull();
    expect(await store.get(first.id)).toBeNull();
    expect(writes).toHaveLength(1);
  });
});

it("a paused patch lookup cannot discard enrichment already retained for the same acquisition", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const { cache, writes } = sharedCache();
  const store = new SharedMobilityDetailStore(cache, 600, 100);
  const first = station("provider", "one");
  await store.store([first], cache);
  const retained = await store.getRetained(first.id);
  assert(retained);
  const pause = pauseNextLookup(cache, "shared-mobility-detail:enrichment:v1:");
  const pending = store.getRetained(first.id);
  await pause.waiting;
  vi.setSystemTime(100_000);
  const enriched = {
    ...first,
    name: "Enriched station",
    contributors: [{ sourceId: "enricher", name: "Enricher" }],
  };
  expect(await store.updateRetained(retained, enriched, cache)).toBe(true);
  pause.release();
  expect(await pending).toMatchObject({ item: enriched, acquiredAt: 0, expiresAt: 600_000 });
  expect(await store.getRetained(first.id)).toMatchObject({
    item: enriched,
    acquiredAt: 0,
    expiresAt: 600_000,
  });
  expect(writes).toHaveLength(2);
});

describe("SharedMobilityDetailStore batch L1 parity and isolation", () => {
  it("preserves exact LRU survivors and eviction order across duplicates and oversized batches", async () => {
    const { cache, values } = sharedCache();
    const store = new SharedMobilityDetailStore(cache, 600, 3);
    const items = [
      station("p", "a"),
      station("p", "b"),
      station("p", "c"),
      station("p", "d"),
      { ...station("p", "b"), availableVehicles: 9 },
      station("p", "e"),
    ];
    await store.store(items, cache);
    // Clear shared cache so only L1 entries remain resolvable.
    values.clear();

    // Reference LRU of size 3 on [a, b, c, d, b(9), e] keeps [d, b(9), e] in that order.
    expect(await store.get(station("p", "a").id)).toBeNull();
    expect(await store.get(station("p", "c").id)).toBeNull();
    expect(await store.get(station("p", "d").id)).toMatchObject({ nativeId: "d" });
    expect(await store.get(station("p", "b").id)).toMatchObject({
      nativeId: "b",
      availableVehicles: 9,
    });
    expect(await store.get(station("p", "e").id)).toMatchObject({ nativeId: "e" });

    // A follow-up batch of size 1 evicts the oldest surviving key ("d") and keeps [b(9), e, f].
    await store.store([station("p", "f")], cache);
    values.clear();
    expect(await store.get(station("p", "d").id)).toBeNull();
    expect(await store.get(station("p", "b").id)).toMatchObject({ availableVehicles: 9 });
    expect(await store.get(station("p", "e").id)).toMatchObject({ nativeId: "e" });
    expect(await store.get(station("p", "f").id)).toMatchObject({ nativeId: "f" });
  });

  it("keeps caller, L1, and shared cache snapshots strictly isolated from mutations", async () => {
    const rawValues = new Map<string, unknown>();
    // Reference-holding cache that does not clone on set/get, verifying store-side isolation.
    const refCache: CacheClient = {
      get: async <T>(key: string) => (rawValues.get(key) as T | undefined) ?? null,
      set: async (key, value) => {
        rawValues.set(key, value);
      },
      del: async (key) => {
        rawValues.delete(key);
      },
      withCache: async (_key, _ttl, load) => load(new AbortController().signal),
    };
    const store = new SharedMobilityDetailStore(refCache, 600, 10);
    const scopedItem = station("provider-a", "st-1");
    const unscopedItem: SharedMobilityStation = {
      ...station("provider-a", "unscoped"),
      id: "",
      name: "Unscoped",
    };

    await store.store([scopedItem, unscopedItem], refCache);

    // Mutate caller inputs after store().
    scopedItem.name = "caller-mutated";
    scopedItem.coordinates[0] = -99;
    unscopedItem.name = "caller-mutated-unscoped";

    // Mutate shared cache snapshot in place.
    const snapshot = [...rawValues.values()][0] as {
      items: Array<{ item: SharedMobilityStation }>;
    };
    expect(snapshot.items).toHaveLength(1);
    const cachedFirst = snapshot.items[0];
    assert(cachedFirst);
    cachedFirst.item.name = "cache-mutated";

    // L1 must remain untouched by both caller and shared-cache mutations.
    const fromL1 = await store.get(scopedItem.id);
    expect(fromL1).toMatchObject({ name: "st-1", coordinates: [13.4, 52.5] });

    const unscopedFromL1 = await store.get("");
    expect(unscopedFromL1).toMatchObject({ name: "Unscoped" });

    // Mutating the returned object must not affect subsequent L1 reads.
    if (fromL1 && "name" in fromL1) fromL1.name = "reader-mutated";
    expect(await store.get(scopedItem.id)).toMatchObject({ name: "st-1" });
  });

  it("handles empty batches, zero L1 capacity, and large snapshots without stack overflow", async () => {
    const { cache, writes } = sharedCache();
    const zeroL1 = new SharedMobilityDetailStore(cache, 600, 0, 15_000);
    await zeroL1.store([], cache);
    expect(writes).toHaveLength(0);

    const many = Array.from({ length: 12_000 }, (_, i) => station("bulk", `s-${i}`));
    await zeroL1.store(many, cache);
    expect(writes).toHaveLength(1);
    expect(await zeroL1.get(many[0]?.id ?? "")).toMatchObject({ nativeId: "s-0" });
    expect(await zeroL1.get(many[11_999]?.id ?? "")).toMatchObject({ nativeId: "s-11999" });
  });
});
