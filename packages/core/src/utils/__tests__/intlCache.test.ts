import { describe, expect, it } from "vitest";
import { createBoundedIntlCache } from "../intlCache";

describe("createBoundedIntlCache", () => {
  it("evicts least-recently-used entries once capacity is reached", () => {
    const cache = createBoundedIntlCache<number, object>(3);
    const ctor = {};
    cache.set(ctor, "a", 1);
    cache.set(ctor, "b", 2);
    cache.set(ctor, "c", 3);
    expect(cache.size()).toBe(3);

    // Touch "a" while full so "b" becomes the oldest entry.
    expect(cache.get(ctor, "a")).toBe(1);
    cache.set(ctor, "d", 4);

    expect(cache.size()).toBe(3);
    expect(cache.get(ctor, "b")).toBeUndefined();
    expect(cache.get(ctor, "a")).toBe(1);
    expect(cache.get(ctor, "c")).toBe(3);
    expect(cache.get(ctor, "d")).toBe(4);
  });

  it("never grows past maxEntries under high cardinality", () => {
    const cache = createBoundedIntlCache<number, object>(16);
    const ctor = {};
    for (let i = 0; i < 500; i++) {
      cache.set(ctor, `key-${i}`, i);
      expect(cache.size()).toBeLessThanOrEqual(16);
    }
    expect(cache.size()).toBe(16);
  });

  it("clears entries when the active Intl constructor reference changes", () => {
    const cache = createBoundedIntlCache<string, object>(8);
    const ctorA = {};
    const ctorB = {};
    cache.set(ctorA, "UTC", "from-a");
    expect(cache.get(ctorA, "UTC")).toBe("from-a");
    expect(cache.get(ctorB, "UTC")).toBeUndefined();
    expect(cache.size()).toBe(0);
  });
});
