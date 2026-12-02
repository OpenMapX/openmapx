import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import type { LoadedIntegration } from "@openmapx/integration-framework";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readIntegrationFile } from "../../integration-files";
import {
  describedFileSha256,
  describeIntegrationFiles,
  retainDescribedFileSets,
} from "../../integration-web-files";
import { registerResponseCompression } from "../../utils/response-compression";
import { integrationFilesRoute } from "../integration-files";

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

async function makeApp(readFile: typeof readIntegrationFile = readIntegrationFile) {
  const instance = Fastify({ logger: false });
  await registerResponseCompression(instance);
  const integrations = [loaded("demo", dir), loaded("off", dir, false), loaded("big", bigDir)];
  await instance.register(integrationFilesRoute, { getIntegrations: () => integrations, readFile });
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
      expect.soft(res.headers["cache-control"], url).toBeUndefined();
    }
  });

  it("answers 404 when the verified read refuses the bytes", async () => {
    await app.close();
    const readFile = vi.fn<typeof readIntegrationFile>(() => null);
    app = await makeApp(readFile);
    const res = await app.inject({
      url: `/api/integration-files/demo/${digest}/dist/web/index.mjs`,
    });
    expect(res.statusCode).toBe(404);
    expect(res.headers["cache-control"]).toBeUndefined();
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
    expect(res.headers["cache-control"]).toBeUndefined();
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
      expect.soft(res.headers["cache-control"], path).toBeUndefined();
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
    expect(res.headers["cache-control"]).toBeUndefined();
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
    expect(describedFileSha256(dir, digest, "assets/a.svg")).toBeUndefined();
    const stale = await app.inject({ url: `/api/integration-files/demo/${digest}/assets/a.svg` });
    expect(stale.statusCode).toBe(404);
    expect(stale.json()).toEqual({ error: "Not found" });
    expect(stale.headers["cache-control"]).toBeUndefined();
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
