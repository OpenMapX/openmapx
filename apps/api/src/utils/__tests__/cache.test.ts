import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../redis.js", () => ({ redis: null }));

describe("withCache", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("calls fn() when redis is null and returns result", async () => {
    const { withCache } = await import("../cache.js");
    const fn = vi.fn().mockResolvedValue({ data: 42 });
    const result = await withCache("key", 60, fn);
    expect(fn).toHaveBeenCalledOnce();
    expect(result).toEqual({ data: 42 });
  });

  it("returns cached value on hit without calling fn()", async () => {
    const store = new Map<string, string>();
    store.set("hit-key", JSON.stringify({ data: "cached" }));
    const mockRedis = {
      get: vi.fn(async (k: string) => store.get(k) ?? null),
    };
    vi.doMock("../../redis.js", () => ({ redis: mockRedis }));
    const { withCache } = await import("../cache.js");
    const fn = vi.fn();
    const result = await withCache("hit-key", 60, fn);
    expect(fn).not.toHaveBeenCalled();
    expect(result).toEqual({ data: "cached" });
  });

  it("calls fn() and writes to cache on miss", async () => {
    const mockRedis = { get: vi.fn(async () => null), eval: vi.fn(async () => 1) };
    vi.doMock("../../redis.js", () => ({ redis: mockRedis }));
    const { withCache } = await import("../cache.js");
    const fn = vi.fn().mockResolvedValue({ data: "fresh" });
    const result = await withCache("miss-key", 300, fn);
    expect(fn).toHaveBeenCalledOnce();
    expect(result).toEqual({ data: "fresh" });
    expect(mockRedis.eval.mock.calls[0]?.slice(3)).toEqual([
      "miss-key",
      expect.any(String),
      "0",
      JSON.stringify({ data: "fresh" }),
      300,
    ]);
  });

  it("neither keeps nor shares what was asked for before a clear", async () => {
    const store = new Map<string, string>();
    const EPOCH = "openmapx:cache-control:epoch";
    vi.doMock("../../redis.js", () => ({
      redis: {
        get: async (key: string) => store.get(key) ?? null,
        set: async (key: string, value: string) => void store.set(key, value),
        publish: async () => 0,
        eval: async (script: string, _keys: number, ...args: string[]) => {
          const [epochKey, key, , epoch, value] = args as [string, string, string, string, string];
          if (!script.startsWith("-- write-if-current")) {
            store.set(epochKey, String(Number(store.get(epochKey) ?? 0) + 1));
          } else if ((store.get(EPOCH) ?? "0") === epoch) store.set(key, value);
          return 1;
        },
      },
    }));
    const { withCacheStatus } = await import("../cache.js");
    const { cacheInvalidation } = await import("../../services/cache-invalidation.js");
    const ask = (fn: () => Promise<string>) =>
      withCacheStatus("cache:area", 3600, fn, { staleOnError: true });
    let release!: (value: string) => void;
    const early = vi.fn(() => new Promise<string>((done) => (release = done)));
    const first = ask(early);
    await vi.waitFor(() => expect(early).toHaveBeenCalled());
    await cacheInvalidation.invalidate(["cache:*"], async () => {});
    // Asked after the clear: an answer of its own, which is kept.
    await expect(ask(async () => "current")).resolves.toMatchObject({ data: "current" });
    release("withdrawn");
    await expect(first).resolves.toMatchObject({ data: "withdrawn" });
    expect(store.get("cache:area")).toBe(JSON.stringify("current"));
    expect([...store.values()]).not.toContain(JSON.stringify("withdrawn"));
  });

  it("falls through to fn() when Redis.get() throws", async () => {
    const mockRedis = {
      get: vi.fn().mockRejectedValue(new Error("connection refused")),
    };
    vi.doMock("../../redis.js", () => ({ redis: mockRedis }));
    const { withCache } = await import("../cache.js");
    const fn = vi.fn().mockResolvedValue({ data: "fallback" });
    const result = await withCache("err-key", 60, fn);
    expect(result).toEqual({ data: "fallback" });
    expect(fn).toHaveBeenCalledOnce();
  });

  it("returns fn() result even when cache write throws", async () => {
    const mockRedis = {
      get: vi.fn(async () => null),
      eval: vi.fn().mockRejectedValue(new Error("write error")),
    };
    vi.doMock("../../redis.js", () => ({ redis: mockRedis }));
    const { withCache } = await import("../cache.js");
    const fn = vi.fn().mockResolvedValue({ data: "ok" });
    const result = await withCache("write-err-key", 60, fn);
    expect(result).toEqual({ data: "ok" });
  });
});

describe("hashKey", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("produces deterministic 16-char hex suffix", async () => {
    const { hashKey } = await import("../cache.js");
    const k1 = hashKey("cache:geocode", "Berlin");
    const k2 = hashKey("cache:geocode", "Berlin");
    expect(k1).toBe(k2);
    expect(k1).toMatch(/^cache:geocode:[a-f0-9]{16}$/);
  });

  it("produces different keys for different data", async () => {
    const { hashKey } = await import("../cache.js");
    expect(hashKey("cache:geocode", "Berlin")).not.toBe(hashKey("cache:geocode", "Munich"));
  });

  it("produces different keys for different prefixes", async () => {
    const { hashKey } = await import("../cache.js");
    expect(hashKey("cache:geocode", "x")).not.toBe(hashKey("cache:autocomplete", "x"));
  });
});

describe("round", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("rounds to 4 decimal places", async () => {
    const { round } = await import("../cache.js");
    expect(round(52.123456789, 4)).toBe(52.1235);
  });

  it("rounds to 2 decimal places", async () => {
    const { round } = await import("../cache.js");
    expect(round(13.405678, 2)).toBe(13.41);
  });
});

describe("roundBboxOutward", () => {
  it("never cuts off part of the area", async () => {
    const { roundBboxOutward } = await import("../cache.js");
    expect(
      roundBboxOutward({ south: 46.556, west: -7.344, north: 46.574, east: -7.326 }, 2),
    ).toEqual({ south: 46.55, west: -7.35, north: 46.58, east: -7.32 });
  });

  it("keeps an area that is already on the grid", async () => {
    const { roundBboxOutward } = await import("../cache.js");
    const bbox = { south: 46.5, west: 7.25, north: 46.75, east: 7.5 };
    expect(roundBboxOutward(bbox, 2)).toEqual(bbox);
  });
});
