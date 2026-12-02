import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import type { LoadedIntegration } from "@openmapx/integration-framework";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import {
  compressFile,
  type FileEncoding,
  integrationFileCache,
  VerifiedFileCache,
} from "../../integration-file-cache";
import { readIntegrationFile } from "../../integration-files";
import {
  describedFile,
  describeIntegrationFiles,
  retainDescribedFileSets,
} from "../../integration-web-files";
import { registerResponseCompression } from "../../utils/response-compression";
import { integrationFilesRoute } from "../integration-files";

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return { ...actual, createHash: vi.fn(actual.createHash) };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    lstatSync: vi.fn(actual.lstatSync),
    readFileSync: vi.fn(actual.readFileSync),
  };
});

const ENTRY_SOURCE = "export default { mapLayer: null };";
const BIG_SOURCE = `export const text = ${JSON.stringify("lorem ipsum dolor sit amet ".repeat(400))};`;
const SVG_SOURCE = "<svg xmlns='http://www.w3.org/2000/svg'/>";

let dir: string;
let bigDir: string;
let digest: string;
let bigEntryUrl: string;
let app: FastifyInstance;

function write(root: string, path: string, contents: string): void {
  const target = join(root, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, contents);
}

function loaded(id: string, directory: string, enabled = true): LoadedIntegration {
  const manifest = { id, domains: [], frontend: { entry: "dist/web/index.mjs" as const } };
  return {
    id,
    manifest,
    config: {},
    directory,
    isBuiltIn: false,
    enabled,
    providers: new Map(),
    strings: {},
    files: describeIntegrationFiles(directory, manifest),
    loadState: "loaded",
    shutdownHandlers: [],
  } as LoadedIntegration;
}

async function makeApp(
  readFile: typeof readIntegrationFile = readIntegrationFile,
  fileCache = new VerifiedFileCache(),
) {
  const instance = Fastify({ logger: false });
  await registerResponseCompression(instance);
  const integrations = [loaded("demo", dir), loaded("off", dir, false), loaded("big", bigDir)];
  await instance.register(integrationFilesRoute, {
    getIntegrations: () => integrations,
    readFile,
    fileCache,
  });
  return instance;
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "openmapx-files-route-"));
  bigDir = mkdtempSync(join(tmpdir(), "openmapx-files-route-big-"));
  write(dir, "dist/web/index.mjs", ENTRY_SOURCE);
  write(dir, "assets/a.svg", SVG_SOURCE);
  write(dir, "assets/page.html", "<script>alert(1)</script>");
  write(dir, "messages/en.json", "{}");
  write(dir, "index.ts", "secret");
  write(bigDir, "dist/web/index.mjs", BIG_SOURCE);
  app = await makeApp();
  digest = describeIntegrationFiles(dir, {})?.digest ?? "";
  const bigDigest = describeIntegrationFiles(bigDir, {})?.digest ?? "";
  bigEntryUrl = `/api/integration-files/big/${bigDigest}/dist/web/index.mjs`;
});

afterEach(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
  rmSync(bigDir, { recursive: true, force: true });
});

describe("integration file delivery route", () => {
  it("serves the entry with a JavaScript type and immutable caching", async () => {
    const res = await app.inject({
      url: `/api/integration-files/demo/${digest}/dist/web/index.mjs`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("text/javascript; charset=utf-8");
    expect(res.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["cross-origin-resource-policy"]).toBe("cross-origin");
    expect(res.headers.etag).toBe(`"${createHash("sha256").update(ENTRY_SOURCE).digest("hex")}"`);
    expect(res.body).toBe(ENTRY_SOURCE);
  });

  it("answers 404 without caching for a stale digest, an integration that is not enabled and a path outside the set", async () => {
    for (const url of [
      `/api/integration-files/demo/${"0".repeat(64)}/dist/web/index.mjs`,
      `/api/integration-files/off/${digest}/dist/web/index.mjs`,
      `/api/integration-files/missing/${digest}/dist/web/index.mjs`,
      `/api/integration-files/demo/${digest}/index.ts`,
      `/api/integration-files/demo/${digest}/assets/..%2Findex.ts`,
      `/api/integration-files/demo/${digest}/assets/missing.png`,
      `/api/integration-files/demo/not-a-digest/dist/web/index.mjs`,
    ]) {
      const res = await app.inject({ url });
      expect.soft(res.statusCode, url).toBe(404);
      expect.soft(res.json(), url).toEqual({ error: "Not found" });
      expect.soft(res.headers["cache-control"], url).toBe("no-store");
    }
  });

  it("neither digests nor serves a file below dist/web other than the entry", async () => {
    await app.close();
    write(dir, "dist/web/chunk.mjs", "export const chunk = 1;");
    write(dir, "dist/web/index.mjs.map", "{}");
    app = await makeApp();
    expect(describeIntegrationFiles(dir, {})?.digest).toBe(digest);
    for (const path of ["dist/web/chunk.mjs", "dist/web/index.mjs.map"]) {
      const res = await app.inject({ url: `/api/integration-files/demo/${digest}/${path}` });
      expect.soft(res.statusCode, path).toBe(404);
    }
    const entry = await app.inject({
      url: `/api/integration-files/demo/${digest}/dist/web/index.mjs`,
    });
    expect(entry.statusCode).toBe(200);
  });

  it("neither digests nor serves a file below assets that the archive layout refuses", async () => {
    await app.close();
    const refused = [
      "assets/.DS_Store",
      "assets/.gitkeep",
      "assets/img/.hidden.svg",
      "assets/My File.svg",
      `assets/${"d/".repeat(8)}deep.svg`,
    ];
    for (const path of refused) write(dir, path, "x");
    app = await makeApp();
    expect(describeIntegrationFiles(dir, {})?.digest).toBe(digest);
    for (const path of refused) {
      const res = await app.inject({
        url: `/api/integration-files/demo/${digest}/${encodeURI(path)}`,
      });
      expect.soft(res.statusCode, path).toBe(404);
    }
    const asset = await app.inject({ url: `/api/integration-files/demo/${digest}/assets/a.svg` });
    expect(asset.statusCode).toBe(200);
  });

  it("never touches the file system for a request path outside the recorded set", async () => {
    await app.close();
    const readFile = vi.fn<typeof readIntegrationFile>(readIntegrationFile);
    app = await makeApp(readFile);
    write(dir, "assets/late.svg", SVG_SOURCE);
    vi.mocked(lstatSync).mockClear();
    vi.mocked(readFileSync).mockClear();
    for (const path of ["assets/late.svg", "assets/missing.png", "messages/../index.ts"]) {
      const res = await app.inject({ url: `/api/integration-files/demo/${digest}/${path}` });
      expect.soft(res.statusCode, path).toBe(404);
    }
    expect(lstatSync).not.toHaveBeenCalled();
    expect(readFileSync).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
    const recorded = await app.inject({
      url: `/api/integration-files/demo/${digest}/assets/a.svg`,
    });
    expect(recorded.statusCode).toBe(200);
    expect(lstatSync).toHaveBeenCalledWith(join(dir, "assets/a.svg"));
    expect(readFile).toHaveBeenCalledWith(dir, "assets/a.svg");
  });

  it("answers 404 when the verified read refuses the bytes", async () => {
    await app.close();
    const readFile = vi.fn<typeof readIntegrationFile>(() => null);
    app = await makeApp(readFile);
    const res = await app.inject({
      url: `/api/integration-files/demo/${digest}/dist/web/index.mjs`,
    });
    expect(res.statusCode).toBe(404);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(readFile).toHaveBeenCalledWith(dir, "dist/web/index.mjs");
  });

  it("compresses a large entry through the shared plugin and never a HEAD", async () => {
    const get = await app.inject({ url: bigEntryUrl, headers: { "accept-encoding": "br" } });
    expect(get.headers["content-encoding"]).toBe("br");
    expect(get.headers.vary).toContain("accept-encoding");
    expect(brotliDecompressSync(get.rawPayload).toString()).toBe(BIG_SOURCE);
    const head = await app.inject({
      method: "HEAD",
      url: bigEntryUrl,
      headers: { "accept-encoding": "br" },
    });
    expect(head.headers["content-encoding"]).toBeUndefined();
  });

  it("answers 304 for a matching ETag", async () => {
    const url = `/api/integration-files/demo/${digest}/dist/web/index.mjs`;
    const etag = `"${createHash("sha256").update(ENTRY_SOURCE).digest("hex")}"`;
    const res = await app.inject({ url, headers: { "if-none-match": etag } });
    expect(res.statusCode).toBe(304);
    expect(res.body).toBe("");
    expect(res.headers.etag).toBe(etag);
    expect(res.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["cross-origin-resource-policy"]).toBe("cross-origin");
  });

  it("sandboxes an SVG and sends HTML only as a download", async () => {
    const svg = await app.inject({ url: `/api/integration-files/demo/${digest}/assets/a.svg` });
    expect(svg.statusCode).toBe(200);
    expect(svg.headers["content-type"]).toBe("image/svg+xml; charset=utf-8");
    expect(svg.headers["content-security-policy"]).toContain("sandbox");
    const html = await app.inject({
      url: `/api/integration-files/demo/${digest}/assets/page.html`,
    });
    expect(html.statusCode).toBe(200);
    expect(html.headers["content-type"]).toBe("application/octet-stream");
    expect(html.headers["content-disposition"]).toBe("attachment");
  });

  it("answers 404 for a file under a prefix that was added after load", async () => {
    write(dir, "assets/late.png", "late");
    const res = await app.inject({ url: `/api/integration-files/demo/${digest}/assets/late.png` });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: "Not found" });
  });

  it("answers 404 for a recorded file whose bytes changed after load", async () => {
    write(dir, "dist/web/index.mjs", "export default { changed: true };");
    const res = await app.inject({
      url: `/api/integration-files/demo/${digest}/dist/web/index.mjs`,
    });
    expect(res.statusCode).toBe(404);
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("never follows a symbolic link to a target outside the integration", async () => {
    await app.close();
    const outside = mkdtempSync(join(tmpdir(), "openmapx-files-route-outside-"));
    try {
      write(outside, "secret.txt", "TOP SECRET");
      symlinkSync(outside, join(dir, "assets/link"), "dir");
      symlinkSync(join(outside, "secret.txt"), join(dir, "assets/file-link.txt"), "file");
      app = await makeApp();
      const files = describeIntegrationFiles(dir, {});
      expect(files?.digest).toBe(digest);
      for (const path of ["assets/link/secret.txt", "assets/file-link.txt"]) {
        const res = await app.inject({ url: `/api/integration-files/demo/${digest}/${path}` });
        expect.soft(res.statusCode, path).toBe(404);
      }
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("never serves the manifest or backend code through a link inside the integration", async () => {
    await app.close();
    write(dir, "integration.json", '{"id":"demo","secret":"MANIFEST"}');
    write(dir, "dist/backend/index.mjs", "BACKEND SECRET");
    symlinkSync("../integration.json", join(dir, "assets/x"), "file");
    symlinkSync("../dist/backend", join(dir, "assets/backend"), "dir");
    app = await makeApp();
    const files = describeIntegrationFiles(dir, {});
    expect(files?.digest).toBe(digest);
    for (const path of ["assets/x", "assets/backend/index.mjs"]) {
      const res = await app.inject({ url: `/api/integration-files/demo/${digest}/${path}` });
      expect.soft(res.statusCode, path).toBe(404);
      expect.soft(res.json(), path).toEqual({ error: "Not found" });
      expect.soft(res.headers["cache-control"], path).toBe("no-store");
    }
  });

  it("never serves through a prefix directory that is itself a link", async () => {
    await app.close();
    write(dir, "translations/en.json", '{"a":"b"}');
    rmSync(join(dir, "messages"), { recursive: true });
    symlinkSync("translations", join(dir, "messages"), "dir");
    app = await makeApp();
    const files = describeIntegrationFiles(dir, {});
    expect(files?.messageLocales).toEqual([]);
    const res = await app.inject({
      url: `/api/integration-files/demo/${files?.digest}/messages/en.json`,
    });
    expect(res.statusCode).toBe(404);
  });

  it("answers 404 for a recorded file swapped for a link after load", async () => {
    write(dir, "copy.svg", SVG_SOURCE);
    rmSync(join(dir, "assets/a.svg"));
    symlinkSync("../copy.svg", join(dir, "assets/a.svg"), "file");
    const res = await app.inject({ url: `/api/integration-files/demo/${digest}/assets/a.svg` });
    expect(res.statusCode).toBe(404);
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("answers 304 for a weak tag and for a list that holds the tag", async () => {
    const url = `/api/integration-files/demo/${digest}/dist/web/index.mjs`;
    const etag = `"${createHash("sha256").update(ENTRY_SOURCE).digest("hex")}"`;
    for (const header of [`W/${etag}`, `"other", ${etag}`, `"a",W/${etag}`]) {
      const res = await app.inject({ url, headers: { "if-none-match": header } });
      expect.soft(res.statusCode, header).toBe(304);
    }
    const miss = await app.inject({ url, headers: { "if-none-match": `"other", W/"x"` } });
    expect(miss.statusCode).toBe(200);
  });

  it("answers 404, not 304, for a matching tag once the bytes changed", async () => {
    const url = `/api/integration-files/demo/${digest}/dist/web/index.mjs`;
    const etag = `"${createHash("sha256").update(ENTRY_SOURCE).digest("hex")}"`;
    write(dir, "dist/web/index.mjs", "export default { changed: true };");
    const res = await app.inject({ url, headers: { "if-none-match": `W/${etag}` } });
    expect(res.statusCode).toBe(404);
  });

  it("serves a record whose files object is a copy of the description", async () => {
    await app.close();
    const record = loaded("demo", dir);
    const copied = { ...record, files: record.files && { ...record.files } };
    app = Fastify({ logger: false });
    await app.register(integrationFilesRoute, { getIntegrations: () => [copied] });
    const res = await app.inject({ url: `/api/integration-files/demo/${digest}/assets/a.svg` });
    expect(res.statusCode).toBe(200);
  });

  it("forgets a superseded digest's set and answers it with the uniform 404", async () => {
    await app.close();
    write(dir, "assets/a.svg", "<svg>v2</svg>");
    const record = loaded("demo", dir);
    retainDescribedFileSets([record]);
    app = Fastify({ logger: false });
    await app.register(integrationFilesRoute, { getIntegrations: () => [record] });
    expect(describedFile(dir, digest, "assets/a.svg")).toBeUndefined();
    const stale = await app.inject({ url: `/api/integration-files/demo/${digest}/assets/a.svg` });
    expect(stale.statusCode).toBe(404);
    expect(stale.json()).toEqual({ error: "Not found" });
    expect(stale.headers["cache-control"]).toBe("no-store");
    const current = await app.inject({
      url: `/api/integration-files/demo/${record.files?.digest}/assets/a.svg`,
    });
    expect(current.statusCode).toBe(200);
    expect(current.body).toBe("<svg>v2</svg>");
  });

  it("serves message files as JSON", async () => {
    const res = await app.inject({ url: `/api/integration-files/demo/${digest}/messages/en.json` });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(res.body).toBe("{}");
  });
});

describe("verified file cache", () => {
  let readFile: Mock<typeof readIntegrationFile>;
  let compress: Mock<typeof compressFile>;
  let fileCache: VerifiedFileCache;

  async function reopen(options: { maxBytes?: number } = {}) {
    await app.close();
    readFile = vi.fn(readIntegrationFile);
    compress = vi.fn(compressFile);
    fileCache = new VerifiedFileCache({ ...options, compress });
    app = await makeApp(readFile, fileCache);
  }

  /** A route over the process-wide cache, which reloads and rollbacks prune. */
  async function reopenShared(records: () => LoadedIntegration[]) {
    await app.close();
    readFile = vi.fn(readIntegrationFile);
    app = Fastify({ logger: false });
    await registerResponseCompression(app);
    await app.register(integrationFilesRoute, { getIntegrations: records, readFile });
  }

  const decode = (encoding: unknown, payload: Buffer) =>
    encoding === "br"
      ? brotliDecompressSync(payload).toString()
      : encoding === "gzip"
        ? gunzipSync(payload).toString()
        : payload.toString();

  beforeEach(() => reopen());

  it("serves a repeated request from memory without reading, hashing or compressing again", async () => {
    const request = { url: bigEntryUrl, headers: { "accept-encoding": "br" } };
    const first = await app.inject(request);
    expect(first.headers["content-encoding"]).toBe("br");
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(compress).toHaveBeenCalledTimes(1);
    const hashes = vi.mocked(createHash).mock.calls.length;

    const second = await app.inject(request);

    expect(second.statusCode).toBe(200);
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(compress).toHaveBeenCalledTimes(1);
    expect(vi.mocked(createHash).mock.calls.length).toBe(hashes);
    expect(brotliDecompressSync(second.rawPayload).toString()).toBe(BIG_SOURCE);
    expect(second.headers).toMatchObject({
      "content-encoding": "br",
      "content-type": "text/javascript; charset=utf-8",
      "content-length": String(second.rawPayload.length),
      "cache-control": "public, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
      "cross-origin-resource-policy": "cross-origin",
      etag: `"${createHash("sha256").update(BIG_SOURCE).digest("hex")}"`,
    });
    expect(second.headers.vary).toContain("accept-encoding");
  });

  it("negotiates the encoding of a held file as the compression plugin does", async () => {
    const uncached = Fastify({ logger: false });
    await registerResponseCompression(uncached);
    await uncached.register(integrationFilesRoute, {
      getIntegrations: () => [loaded("big", bigDir)],
      fileCache: new VerifiedFileCache({ maxBytes: 1 }),
    });
    const cases: Array<[string | undefined, FileEncoding | undefined]> = [
      ["br", "br"],
      ["gzip", "gzip"],
      ["gzip, deflate, br", "br"],
      ["BR", "br"],
      ["br;q=0.5, gzip", "gzip"],
      ["br;q=0, gzip;q=0.1", "gzip"],
      ["*", "gzip"],
      ["x-gzip", "gzip"],
      ["identity", undefined],
      ["deflate", undefined],
      ["br;q=0, gzip;q=0", undefined],
      [undefined, undefined],
    ];
    try {
      for (const [header, expected] of cases) {
        const headers = header === undefined ? {} : { "accept-encoding": header };
        // The first request fills the cache, the second is answered from it.
        await app.inject({ url: bigEntryUrl, headers });
        const res = await app.inject({ url: bigEntryUrl, headers });
        const label = String(header);
        expect.soft(res.headers["content-encoding"], label).toBe(expected);
        expect.soft(res.headers.vary, label).toContain("accept-encoding");
        expect.soft(res.headers["content-length"], label).toBe(String(res.rawPayload.length));
        expect.soft(decode(expected, res.rawPayload), label).toBe(BIG_SOURCE);
        const plugin = await uncached.inject({ url: bigEntryUrl, headers });
        expect.soft(plugin.headers["content-encoding"], label).toBe(expected);
      }
      expect(readFile).toHaveBeenCalledTimes(1);
      expect(compress).toHaveBeenCalledTimes(2);
    } finally {
      await uncached.close();
    }
  });

  it("answers 304 for a held file without reading it", async () => {
    const first = await app.inject({ url: bigEntryUrl });
    const res = await app.inject({
      url: bigEntryUrl,
      headers: { "if-none-match": first.headers.etag },
    });
    expect(res.statusCode).toBe(304);
    expect(res.body).toBe("");
    expect(res.headers.etag).toBe(first.headers.etag);
    expect(res.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(readFile).toHaveBeenCalledTimes(1);
  });

  it("answers HEAD for a held file with its identity length and no encoding", async () => {
    await app.inject({ url: bigEntryUrl, headers: { "accept-encoding": "br" } });
    const res = await app.inject({
      method: "HEAD",
      url: bigEntryUrl,
      headers: { "accept-encoding": "br" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe("");
    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(res.headers["content-length"]).toBe(String(Buffer.byteLength(BIG_SOURCE)));
    expect(res.headers["content-type"]).toBe("text/javascript; charset=utf-8");
    expect(readFile).toHaveBeenCalledTimes(1);
  });

  it("shares one read and one compression among concurrent first requests", async () => {
    const request = { url: bigEntryUrl, headers: { "accept-encoding": "br" } };
    const replies = await Promise.all([1, 2, 3, 4].map(() => app.inject(request)));
    for (const res of replies) {
      expect(res.statusCode).toBe(200);
      expect(brotliDecompressSync(res.rawPayload).toString()).toBe(BIG_SOURCE);
    }
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(compress).toHaveBeenCalledTimes(1);
  });

  it("evicts the least recently used file beyond its budget", async () => {
    await reopen({ maxBytes: 60 });
    const entry = `/api/integration-files/demo/${digest}/dist/web/index.mjs`;
    const svg = `/api/integration-files/demo/${digest}/assets/a.svg`;
    await app.inject({ url: entry });
    await app.inject({ url: entry });
    expect(readFile).toHaveBeenCalledTimes(1);
    await app.inject({ url: svg });
    expect(fileCache.heldBytes).toBe(Buffer.byteLength(SVG_SOURCE));
    const again = await app.inject({ url: entry });
    expect(again.body).toBe(ENTRY_SOURCE);
    expect(readFile).toHaveBeenCalledTimes(3);
  });

  it("serves a file larger than its budget without holding it, compressed by the plugin", async () => {
    await reopen({ maxBytes: 100 });
    const request = { url: bigEntryUrl, headers: { "accept-encoding": "br" } };
    for (const _ of [1, 2]) {
      const res = await app.inject(request);
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-encoding"]).toBe("br");
      expect(brotliDecompressSync(res.rawPayload).toString()).toBe(BIG_SOURCE);
    }
    expect(readFile).toHaveBeenCalledTimes(2);
    expect(compress).not.toHaveBeenCalled();
    expect(fileCache.heldBytes).toBe(0);
  });

  it("holds nothing for bytes that do not match the recorded hash", async () => {
    const url = `/api/integration-files/demo/${digest}/dist/web/index.mjs`;
    write(dir, "dist/web/index.mjs", "export default { changed: true };");
    const refused = await app.inject({ url });
    expect(refused.statusCode).toBe(404);
    expect(refused.headers["cache-control"]).toBe("no-store");
    expect(fileCache.heldBytes).toBe(0);
    write(dir, "dist/web/index.mjs", ENTRY_SOURCE);
    const restored = await app.inject({ url });
    expect(restored.statusCode).toBe(200);
    expect(restored.body).toBe(ENTRY_SOURCE);
  });

  it("keeps serving the recorded bytes once held, whatever later replaces the file", async () => {
    const url = `/api/integration-files/demo/${digest}/assets/a.svg`;
    expect((await app.inject({ url })).body).toBe(SVG_SOURCE);
    write(dir, "other.svg", "<svg>other</svg>");
    rmSync(join(dir, "assets/a.svg"));
    symlinkSync("../other.svg", join(dir, "assets/a.svg"), "file");
    const res = await app.inject({ url });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe(SVG_SOURCE);
    expect(readFile).toHaveBeenCalledTimes(1);
  });

  it("sends the verified bytes uncompressed when compressing them fails, and retries later", async () => {
    compress.mockRejectedValueOnce(new Error("boom"));
    const warn = vi.spyOn(app.log, "warn");
    const request = { url: bigEntryUrl, headers: { "accept-encoding": "br" } };

    const replies = await Promise.all([app.inject(request), app.inject(request)]);

    for (const res of replies) {
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-encoding"]).toBeUndefined();
      expect(res.headers["content-length"]).toBe(String(Buffer.byteLength(BIG_SOURCE)));
      expect(res.headers.vary).toContain("accept-encoding");
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.body).toBe(BIG_SOURCE);
    }
    expect(compress).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);

    const retried = await app.inject(request);
    expect(retried.headers["content-encoding"]).toBe("br");
    expect(brotliDecompressSync(retried.rawPayload).toString()).toBe(BIG_SOURCE);
    expect(compress).toHaveBeenCalledTimes(2);
    expect(readFile).toHaveBeenCalledTimes(1);
  });

  it("checks the recorded set before answering from a held file", async () => {
    const path = "assets/a.svg";
    const committed = loaded("demo", dir);
    await app.close();
    app = Fastify({ logger: false });
    await app.register(integrationFilesRoute, {
      getIntegrations: () => [committed],
      readFile,
      fileCache,
    });
    const url = `/api/integration-files/demo/${digest}/${path}`;
    expect((await app.inject({ url })).statusCode).toBe(200);

    write(dir, path, "<svg>v2</svg>");
    retainDescribedFileSets([loaded("demo", dir)]);

    // The private cache is not pruned, so only the set check refuses the file.
    expect(fileCache.get(dir, digest, path)).toBeDefined();
    const res = await app.inject({ url });
    expect(res.statusCode).toBe(404);
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("drops a superseded digest's files on reload and answers it with the uniform 404", async () => {
    const path = "assets/a.svg";
    const committed = loaded("demo", dir);
    let records = [committed];
    await reopenShared(() => records);
    const staleUrl = `/api/integration-files/demo/${digest}/${path}`;
    expect((await app.inject({ url: staleUrl })).statusCode).toBe(200);
    expect(integrationFileCache.get(dir, digest, path)).toBeDefined();

    write(dir, path, "<svg>v2</svg>");
    const next = loaded("demo", dir);
    retainDescribedFileSets([next]);

    expect(integrationFileCache.get(dir, digest, path)).toBeUndefined();
    const stale = await app.inject({ url: staleUrl });
    expect(stale.statusCode).toBe(404);
    expect(stale.headers["cache-control"]).toBe("no-store");
    records = [next];
    const current = await app.inject({
      url: `/api/integration-files/demo/${next.files?.digest}/${path}`,
    });
    expect(current.body).toBe("<svg>v2</svg>");
  });

  it("keeps the committed digest's files through a reload that rolls back", async () => {
    const path = "assets/a.svg";
    const committed = loaded("demo", dir);
    await reopenShared(() => [committed]);
    const url = `/api/integration-files/demo/${digest}/${path}`;
    expect((await app.inject({ url })).statusCode).toBe(200);

    write(dir, path, "<svg>v2</svg>");
    const staged = loaded("demo", dir);
    retainDescribedFileSets([committed]);

    expect(describedFile(dir, staged.files?.digest ?? "", path)).toBeUndefined();
    expect(integrationFileCache.get(dir, digest, path)).toBeDefined();
    const res = await app.inject({ url });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe(SVG_SOURCE);
    expect(readFile).toHaveBeenCalledTimes(1);
  });
});
