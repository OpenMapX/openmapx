import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { type FileEncoding, VerifiedFileCache } from "../integration-file-cache";

const bytesOf = (size: number, fill = "a") => Buffer.from(fill.repeat(size));

describe("VerifiedFileCache", () => {
  it("returns an added file under its directory, digest and path only", () => {
    const cache = new VerifiedFileCache({ maxBytes: 1000 });
    const bytes = bytesOf(10);
    cache.add("/dir", "d1", "assets/a.svg", bytes, "sha");
    expect(cache.get("/dir", "d1", "assets/a.svg")).toMatchObject({ bytes, sha256: "sha" });
    expect(cache.get("/dir", "d2", "assets/a.svg")).toBeUndefined();
    expect(cache.get("/other", "d1", "assets/a.svg")).toBeUndefined();
    expect(cache.get("/dir", "d1", "assets/b.svg")).toBeUndefined();
    expect(cache.heldBytes).toBe(10);
  });

  it("evicts the least recently used file to stay within its budget", () => {
    const cache = new VerifiedFileCache({ maxBytes: 250 });
    cache.add("/dir", "d", "a", bytesOf(100), "a");
    cache.add("/dir", "d", "b", bytesOf(100), "b");
    // Touching `a` makes `b` the least recently used one.
    cache.get("/dir", "d", "a");
    cache.add("/dir", "d", "c", bytesOf(100), "c");
    expect(cache.get("/dir", "d", "b")).toBeUndefined();
    expect(cache.get("/dir", "d", "a")).toBeDefined();
    expect(cache.get("/dir", "d", "c")).toBeDefined();
    expect(cache.heldBytes).toBe(200);
  });

  it("does not hold a file larger than its budget", () => {
    const cache = new VerifiedFileCache({ maxBytes: 100 });
    cache.add("/dir", "d", "small", bytesOf(50), "s");
    expect(cache.add("/dir", "d", "big", bytesOf(101), "b")).toBeUndefined();
    expect(cache.get("/dir", "d", "big")).toBeUndefined();
    expect(cache.get("/dir", "d", "small")).toBeDefined();
    expect(cache.heldBytes).toBe(50);
  });

  it("compresses a file once per encoding and counts the forms against the budget", async () => {
    const compress = vi.fn(async (_encoding: FileEncoding, bytes: Buffer) => bytes.subarray(0, 10));
    const cache = new VerifiedFileCache({ maxBytes: 1000, compress });
    const file = cache.add("/dir", "d", "a", bytesOf(100), "a");
    if (!file) throw new Error("not cached");
    const [first, second] = await Promise.all([cache.encode(file, "br"), cache.encode(file, "br")]);
    expect(first).toBe(second);
    await cache.encode(file, "gzip");
    expect(compress).toHaveBeenCalledTimes(2);
    expect(cache.heldBytes).toBe(120);
  });

  it("evicts older files when a compressed form pushes it over the budget", async () => {
    const compress = async (_encoding: FileEncoding, bytes: Buffer) => bytes.subarray(0, 60);
    const cache = new VerifiedFileCache({ maxBytes: 250, compress });
    cache.add("/dir", "d", "old", bytesOf(100), "o");
    const file = cache.add("/dir", "d", "new", bytesOf(100), "n");
    if (!file) throw new Error("not cached");
    await cache.encode(file, "br");
    expect(cache.get("/dir", "d", "old")).toBeUndefined();
    expect(cache.get("/dir", "d", "new")).toBeDefined();
    expect(cache.heldBytes).toBe(160);
  });

  it("builds real brotli and gzip forms by default", async () => {
    const cache = new VerifiedFileCache({ maxBytes: 100_000 });
    const text = "lorem ipsum ".repeat(500);
    const file = cache.add("/dir", "d", "a.js", Buffer.from(text), "a");
    if (!file) throw new Error("not cached");
    expect(brotliDecompressSync(await cache.encode(file, "br")).toString()).toBe(text);
    expect(gunzipSync(await cache.encode(file, "gzip")).toString()).toBe(text);
  });

  it("retries a compression that failed", async () => {
    const compress = vi
      .fn<(encoding: FileEncoding, bytes: Buffer) => Promise<Buffer>>()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce(Buffer.from("ok"));
    const cache = new VerifiedFileCache({ maxBytes: 1000, compress });
    const file = cache.add("/dir", "d", "a", bytesOf(100), "a");
    if (!file) throw new Error("not cached");
    await expect(cache.encode(file, "br")).rejects.toThrow("boom");
    expect((await cache.encode(file, "br")).toString()).toBe("ok");
  });

  it("does not count a form that finishes after its file was dropped", async () => {
    let release: (encoded: Buffer) => void = () => {};
    const compress = () =>
      new Promise<Buffer>((resolve) => {
        release = resolve;
      });
    const cache = new VerifiedFileCache({ maxBytes: 1000, compress });
    const file = cache.add("/dir", "d", "a", bytesOf(100), "a");
    if (!file) throw new Error("not cached");
    const pending = cache.encode(file, "br");
    cache.retain(() => false);
    expect(cache.heldBytes).toBe(0);
    release(bytesOf(10));
    expect((await pending).length).toBe(10);
    expect(cache.heldBytes).toBe(0);
  });

  it("keeps only the files of the sets it is told to retain", () => {
    const cache = new VerifiedFileCache({ maxBytes: 1000 });
    cache.add("/dir", "old", "a", bytesOf(10), "a");
    cache.add("/dir", "new", "a", bytesOf(10), "a");
    cache.add("/gone", "x", "a", bytesOf(10), "a");
    cache.retain((directory, digest) => directory === "/dir" && digest === "new");
    expect(cache.get("/dir", "old", "a")).toBeUndefined();
    expect(cache.get("/gone", "x", "a")).toBeUndefined();
    expect(cache.get("/dir", "new", "a")).toBeDefined();
    expect(cache.heldBytes).toBe(10);
  });
});
