import type postgres from "postgres";
import { describe, expect, it, vi } from "vitest";
import {
  cosineSimilarity,
  type EmbeddingCache,
  type EmbeddingCacheEntry,
  embed,
  embedUncached,
  ensureEmbeddingModel,
  SqlEmbeddingCache,
} from "../../src/jobs/overture/embeddings.js";

function deferredVoid() {
  let resolve!: () => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

class MemoryCache implements EmbeddingCache {
  private store = new Map<string, number[]>();

  async getMany(): Promise<Map<string, number[]>> {
    return this.store;
  }

  async setMany(entries: EmbeddingCacheEntry[]): Promise<void> {
    for (const { hash, embedding } of entries) this.store.set(hash, embedding);
  }
}

function makeFetchImpl(embedding: number[]): typeof fetch {
  return vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => {
    return {
      ok: true,
      json: async () => ({ embedding }),
    } as Response;
  });
}

describe("cosineSimilarity", () => {
  it("returns ~1 for identical vectors", () => {
    expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1, 5);
  });

  it("returns ~0 for orthogonal vectors", () => {
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0, 5);
  });

  it("returns ~-1 for opposite vectors", () => {
    expect(cosineSimilarity([1, 0], [-1, 0])).toBeCloseTo(-1, 5);
  });

  it("returns 0 when one vector is the zero vector", () => {
    expect(cosineSimilarity([0, 0], [1, 0])).toBe(0);
  });

  it("returns 0 for mismatched-length vectors (stale cache guard)", () => {
    expect(cosineSimilarity([1, 0, 0], [1, 0])).toBe(0);
    expect(cosineSimilarity([1, 0], [1, 0, 0])).toBe(0);
  });
});

describe("embed", () => {
  it("calls fetchImpl once per text and returns arrays with the right length", async () => {
    const embedding = [0.1, 0.2, 0.3];
    const fetchImpl = makeFetchImpl(embedding);
    const cache = new MemoryCache();

    const texts = ["hello", "world"];
    const result = await embed(texts, { fetchImpl, cache });

    expect(result).toHaveLength(2);
    expect(result[0]).toEqual(embedding);
    expect(result[1]).toEqual(embedding);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("second call with same text uses cache (fetchImpl not called again)", async () => {
    const embedding = [0.5, 0.6];
    const fetchImpl = makeFetchImpl(embedding);
    const cache = new MemoryCache();

    await embed(["cached text"], { fetchImpl, cache });
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const result2 = await embed(["cached text"], { fetchImpl, cache });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result2[0]).toEqual(embedding);
  });

  it("only fetches cache misses on partial hit", async () => {
    const embedding = [0.1, 0.2];
    const fetchImpl = makeFetchImpl(embedding);
    const cache = new MemoryCache();

    await embed(["first"], { fetchImpl, cache });
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    await embed(["first", "second"], { fetchImpl, cache });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe("embedUncached", () => {
  it("stops dispatching after a fatal batch error while active requests finish", async () => {
    const release = deferredVoid();
    const failure = deferredVoid();
    const started: number[] = [];
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const index = Number(JSON.parse(String(init?.body)).prompt);
      started.push(index);
      if (index === 0) await failure.promise;
      else await release.promise;
      return new Response(JSON.stringify({ embedding: [index] }));
    });
    const expected = new Error("fatal model failure");
    const work = embedUncached(
      Array.from({ length: 12 }, (_, i) => String(i)),
      { fetchImpl },
    );
    const observed = work.catch((error: unknown) => error);
    try {
      await vi.waitFor(() => expect(started).toHaveLength(8));
      failure.reject(expected);
      expect(await observed).toBe(expected);
    } finally {
      release.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(started).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  it("keeps input ordering while fetching at most eight embeddings at once", async () => {
    const release = deferredVoid();
    let active = 0;
    let peak = 0;
    const started: number[] = [];
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const index = Number(JSON.parse(String(init?.body)).prompt);
      started.push(index);
      active++;
      peak = Math.max(peak, active);
      await release.promise;
      active--;
      return new Response(JSON.stringify({ embedding: [index] }));
    });
    const work = embedUncached(
      Array.from({ length: 12 }, (_, i) => String(i)),
      { fetchImpl },
    );
    try {
      await vi.waitFor(() => expect(started).toHaveLength(8));
    } finally {
      release.resolve();
    }
    expect(await work).toEqual(Array.from({ length: 12 }, (_, i) => [i]));
    expect(peak).toBe(8);
    expect(fetchImpl).toHaveBeenCalledTimes(12);
  });

  it("does not check the cache and always calls fetchImpl", async () => {
    const embedding = [0.3, 0.4];
    const fetchImpl = makeFetchImpl(embedding);
    const cache = new MemoryCache();

    await embed(["text"], { fetchImpl, cache });
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    await embedUncached(["text"], { fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe("ensureEmbeddingModel", () => {
  it("posts { model, stream: false } — not { name }", async () => {
    const fetchImpl = vi.fn(async () => ({ ok: true }) as Response);
    await ensureEmbeddingModel("mxbai-embed-large", "http://localhost:11434", fetchImpl);

    expect(fetchImpl).toHaveBeenCalledOnce();
    const call = fetchImpl.mock.calls[0] as unknown as [string, RequestInit | undefined];
    const [url, init] = call;
    expect(url).toBe("http://localhost:11434/api/pull");
    const body = JSON.parse(init?.body as string);
    expect(body).toEqual({ model: "mxbai-embed-large", stream: false });
  });

  it("throws on non-ok response", async () => {
    const fetchImpl = vi.fn(
      async () => ({ ok: false, status: 404, statusText: "Not Found" }) as Response,
    );
    await expect(
      ensureEmbeddingModel("bad-model", "http://localhost:11434", fetchImpl),
    ).rejects.toThrow(/pull request failed/);
  });
});

function createFakeEmbeddingSql() {
  const store = new Map<string, number[]>();
  const calls: Array<{ kind: "ddl" | "select" | "insert"; rowCount: number }> = [];
  let failNextSelect: Error | null = null;
  let failNextInsert: Error | null = null;
  let failNextDdl: Error | null = null;

  const unsafe = vi.fn(async (query: string, params: unknown[] = []) => {
    const normalized = query.trim().replace(/\s+/g, " ");
    if (
      normalized.startsWith("SELECT pg_advisory_xact_lock") ||
      normalized.includes("CREATE SCHEMA")
    ) {
      if (failNextDdl) {
        const err = failNextDdl;
        failNextDdl = null;
        throw err;
      }
      calls.push({ kind: "ddl", rowCount: 0 });
      return [];
    }
    if (normalized.startsWith("SELECT text_hash, embedding FROM")) {
      if (failNextSelect) {
        const err = failNextSelect;
        failNextSelect = null;
        throw err;
      }
      const hashes = params[0] as string[];
      calls.push({ kind: "select", rowCount: hashes.length });
      const rows: Array<{ text_hash: string; embedding: number[] }> = [];
      for (const hash of hashes) {
        const embedding = store.get(hash);
        if (embedding) rows.push({ text_hash: hash, embedding });
      }
      return rows;
    }
    if (normalized.startsWith("SELECT embedding FROM")) {
      if (failNextSelect) {
        const err = failNextSelect;
        failNextSelect = null;
        throw err;
      }
      const hash = params[0] as string;
      calls.push({ kind: "select", rowCount: 1 });
      const embedding = store.get(hash);
      return embedding ? [{ embedding }] : [];
    }
    if (normalized.startsWith("INSERT INTO")) {
      if (failNextInsert) {
        const err = failNextInsert;
        failNextInsert = null;
        throw err;
      }
      const rowCount = params.length / 3;
      calls.push({ kind: "insert", rowCount });
      for (let i = 0; i < params.length; i += 3) {
        const hash = params[i] as string;
        const embedding = params[i + 2] as number[];
        if (!store.has(hash)) store.set(hash, embedding);
      }
      return [];
    }
    return [];
  });

  const sql = {
    unsafe,
    begin: vi.fn(async (fn: (tx: { unsafe: typeof unsafe }) => Promise<unknown>) => fn({ unsafe })),
  } as unknown as postgres.Sql;

  return {
    sql,
    store,
    calls,
    setFailNextSelect(error: Error) {
      failNextSelect = error;
    },
    setFailNextInsert(error: Error) {
      failNextInsert = error;
    },
    setFailNextDdl(error: Error) {
      failNextDdl = error;
    },
  };
}

describe("SqlEmbeddingCache bulk operations", () => {
  it("chunks getMany (>5,000 hashes) and setMany (>1,000 rows) to eliminate N+1 SQL queries", async () => {
    const fake = createFakeEmbeddingSql();
    const cache = new SqlEmbeddingCache(fake.sql);
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const prompt = (JSON.parse(String(init?.body)) as { prompt: string }).prompt;
      const id = Number(prompt.slice(5));
      return { ok: true, json: async () => ({ embedding: [id, id + 0.5] }) } as Response;
    });

    const texts = Array.from({ length: 5_500 }, (_, i) => `place${i}`);
    // Append a duplicate to confirm deduplication and output ordering.
    texts.push("place42");

    const cold = await embed(texts, { fetchImpl, cache });
    expect(cold).toHaveLength(5_501);
    expect(cold[0]).toEqual([0, 0.5]);
    expect(cold[5_499]).toEqual([5_499, 5_499.5]);
    expect(cold[5_500]).toEqual([42, 42.5]);
    expect(fetchImpl).toHaveBeenCalledTimes(5_500);

    const coldSelects = fake.calls.filter((c) => c.kind === "select");
    const coldInserts = fake.calls.filter((c) => c.kind === "insert");
    expect(coldSelects.map((c) => c.rowCount)).toEqual([5_000, 500]);
    expect(coldInserts.map((c) => c.rowCount)).toEqual([1_000, 1_000, 1_000, 1_000, 1_000, 500]);

    // Warm run should hit cache in 2 chunked SELECTs and 0 INSERTs / 0 fetches.
    fake.calls.length = 0;
    const warm = await embed(texts, { fetchImpl, cache });
    expect(warm).toEqual(cold);
    expect(fetchImpl).toHaveBeenCalledTimes(5_500);
    expect(fake.calls.filter((c) => c.kind === "select").map((c) => c.rowCount)).toEqual([
      5_000, 500,
    ]);
    expect(fake.calls.filter((c) => c.kind === "insert")).toHaveLength(0);
  });

  it("keeps finished vectors when a request fails, so a retry requests only the missing ones", async () => {
    const fake = createFakeEmbeddingSql();
    const cache = new SqlEmbeddingCache(fake.sql);
    let failing = true;
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const { prompt } = JSON.parse(String(init?.body)) as { prompt: string };
      if (failing && prompt === "place1200") return new Response(null, { status: 503 });
      return new Response(JSON.stringify({ embedding: [Number(prompt.slice(5))] }));
    });
    const texts = Array.from({ length: 1_500 }, (_, i) => `place${i}`);

    await expect(embed(texts, { fetchImpl, cache })).rejects.toThrow("503");
    const stored = fake.store.size;
    expect(stored).toBeGreaterThanOrEqual(1_190);
    expect(fake.calls.filter((c) => c.kind === "insert")[0]?.rowCount).toBe(1_000);

    failing = false;
    fetchImpl.mockClear();
    expect(await embed(texts, { fetchImpl, cache })).toEqual(texts.map((_, i) => [i]));
    expect(fetchImpl).toHaveBeenCalledTimes(1_500 - stored);
  });

  it("waits for a block that is still being written before it reports a failed request", async () => {
    const firstBlock = deferredVoid();
    const setMany = vi.fn(async (entries: unknown[]) => {
      if (entries.length === 1_000) await firstBlock.promise;
    });
    const cache = { getMany: async () => new Map(), setMany };
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const { prompt } = JSON.parse(String(init?.body)) as { prompt: string };
      if (prompt === "place1200") return new Response(null, { status: 503 });
      return new Response(JSON.stringify({ embedding: [1] }));
    });
    const reported = vi.fn();
    const work = embed(
      Array.from({ length: 1_500 }, (_, i) => `place${i}`),
      { fetchImpl, cache },
    ).catch(reported);

    await vi.waitFor(() => expect(setMany).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setImmediate(resolve));
    expect(reported).not.toHaveBeenCalled();

    firstBlock.resolve();
    await work;
    expect(reported).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("503") }),
    );
  });

  it("reports the failed request even when storing the finished vectors fails too", async () => {
    const setMany = vi.fn(() => {
      throw new Error("insert dropped");
    });
    const cache = { getMany: async () => new Map(), setMany };
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const { prompt } = JSON.parse(String(init?.body)) as { prompt: string };
      if (prompt === "ok") return new Response(JSON.stringify({ embedding: [1] }));
      await new Promise((resolve) => setImmediate(resolve));
      return new Response(null, { status: 503 });
    });

    await expect(embed(["ok", "bad"], { fetchImpl, cache })).rejects.toThrow("503");
    expect(setMany).toHaveBeenCalledWith([expect.objectContaining({ embedding: [1] })]);
  });

  it("handles partial cache hits with bulk reads and inserts only misses in input order", async () => {
    const fake = createFakeEmbeddingSql();
    const cache = new SqlEmbeddingCache(fake.sql);
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const prompt = (JSON.parse(String(init?.body)) as { prompt: string }).prompt;
      return {
        ok: true,
        json: async () => ({ embedding: [prompt.length, prompt.charCodeAt(0)] }),
      } as Response;
    });

    await embed(["alpha", "gamma"], { fetchImpl, cache });
    fake.calls.length = 0;
    fetchImpl.mockClear();

    const mixed = await embed(["alpha", "beta", "gamma", "delta"], { fetchImpl, cache });
    expect(mixed).toEqual([
      [5, 97],
      [4, 98],
      [5, 103],
      [5, 100],
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fake.calls.filter((c) => c.kind === "select")).toEqual([
      { kind: "select", rowCount: 4 },
    ]);
    expect(fake.calls.filter((c) => c.kind === "insert")).toEqual([
      { kind: "insert", rowCount: 2 },
    ]);
  });

  it("surfaces dropped DB errors on setup, bulk read, and bulk write and recovers on retry", async () => {
    const fake = createFakeEmbeddingSql();
    const cache = new SqlEmbeddingCache(fake.sql);
    const fetchImpl = makeFetchImpl([0.25, 0.75]);

    fake.setFailNextDdl(new Error("ECONNRESET: ddl dropped"));
    await expect(embed(["a"], { fetchImpl, cache })).rejects.toThrow("ECONNRESET: ddl dropped");

    fake.setFailNextSelect(new Error("ECONNRESET: select dropped"));
    await expect(embed(["a", "b"], { fetchImpl, cache })).rejects.toThrow(
      "ECONNRESET: select dropped",
    );

    fake.setFailNextInsert(new Error("ECONNRESET: insert dropped"));
    await expect(embed(["a", "b"], { fetchImpl, cache })).rejects.toThrow(
      "ECONNRESET: insert dropped",
    );

    // Next call after recovery succeeds cleanly.
    const recovered = await embed(["a", "b"], { fetchImpl, cache });
    expect(recovered).toEqual([
      [0.25, 0.75],
      [0.25, 0.75],
    ]);
  });
});
