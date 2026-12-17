import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { changeTachyon, tachyonStatus } from "../src/lib/tachyon";

let root: string;
let live: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tachyon-"));
  live = join(root, "data/tachyon");
  mkdirSync(live, { recursive: true });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true });
});

const date = "2026-12-13";
function shard(cc: string, version = 4, extra: string[] = [], rev = 2) {
  const meta = Buffer.from(
    JSON.stringify({
      cc,
      rev,
      data_date: date,
      entries: 100,
      sources: ["OpenStreetMap (ODbL) via a Photon dump", ...extra],
    }),
  );
  const head = Buffer.alloc(40);
  head.write("TACHYON");
  head[7] = version;
  [1, 1, 40, meta.length].forEach((value, i) => {
    head.writeBigUInt64LE(BigInt(value), 8 + i * 8);
  });
  return Buffer.concat([head, meta]);
}

function registry(files: Record<string, Buffer>, corrupt?: string) {
  const blobs = new Map<string, Buffer>();
  function store(file: Buffer) {
    const sha = createHash("sha256").update(file).digest("hex");
    blobs.set(sha, file);
    return sha;
  }
  const shards = Object.fromEntries(
    Object.entries(files).map(([code, file]) => {
      const sha256 = store(file);
      if (code === corrupt) blobs.set(sha256, Buffer.alloc(file.length));
      return [
        code,
        { data_date: date, files: [{ name: `${code}.idx`, bytes: file.length, sha256 }] },
      ];
    }),
  );
  const catalog = Buffer.from(JSON.stringify({ format: "v4", shards }));
  const layer = {
    digest: `sha256:${store(catalog)}`,
    size: catalog.length,
    annotations: { "org.opencontainers.image.title": "shards.json" },
  };
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.includes("/token?")) return Response.json({ token: "anonymous" });
    if (url.endsWith("/manifests/v4-index")) return Response.json({ layers: [layer] });
    const bytes = blobs.get(url.slice(-64));
    if (!bytes) throw Error("Unexpected request");
    return new Response(new Uint8Array(bytes));
  });
}

it("previews and installs the whole catalogue on a fresh instance, including world places", async () => {
  const de = shard("de");
  const world = shard("world");
  registry({ de, world });
  await changeTachyon(root, "download", [], true);
  expect(console.log).toHaveBeenCalledWith(
    expect.stringContaining(`${de.length + world.length} bytes`),
  );
  expect(existsSync(join(live, "de.idx"))).toBe(false);
  await changeTachyon(root, "download", []);
  expect(readFileSync(join(live, "de.idx"))).toEqual(de);
  expect(readFileSync(join(live, "world.idx"))).toEqual(world);
});

it("refreshes only installed indexes until planet is requested, skipping current files", async () => {
  registry({ de: shard("de"), nl: shard("nl"), world: shard("world") });
  writeFileSync(join(live, "de.idx"), shard("de", 3));
  await changeTachyon(root, "download", []);
  expect(readFileSync(join(live, "de.idx"))).toEqual(shard("de"));
  expect(existsSync(join(live, "nl.idx"))).toBe(false);
  expect(existsSync(join(live, "world.idx"))).toBe(false);
  await changeTachyon(root, "download", ["planet"]);
  expect(console.log).toHaveBeenCalledWith(
    expect.stringContaining(`${shard("nl").length + shard("world").length} bytes`),
  );
  expect(readFileSync(join(live, "nl.idx"))).toEqual(shard("nl"));
  expect(readFileSync(join(live, "world.idx"))).toEqual(shard("world"));
});

it("rejects unsafe catalogue keys before staging a worldwide download", async () => {
  registry({ de: shard("de"), world: shard("world"), "../escape": shard("../escape") });
  await expect(changeTachyon(root, "download", [])).rejects.toThrow("Invalid Tachyon index code");
  expect(existsSync(join(live, "de.idx"))).toBe(false);
});

it("preserves the previous v3 file across a repeat download and rolls back only that country", async () => {
  const active = join(live, "de.idx");
  writeFileSync(active, shard("de", 3));
  registry({ de: shard("de"), world: shard("world") });
  await changeTachyon(root, "download", ["DE", "world"]);
  await changeTachyon(root, "download", ["de"]);
  expect(readFileSync(active)).toEqual(shard("de"));
  tachyonStatus(root);
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining("de.idx.previous  v3"));
  await changeTachyon(root, "rollback", ["de"]);
  expect(readFileSync(active)).toEqual(shard("de", 3));
  expect(readFileSync(join(live, "world.idx"))).toEqual(shard("world"));
});

it.each([
  ["corrupt", shard("nl"), /SHA-256/],
  ["swapped", shard("be"), /nl/],
  ["unreviewed", shard("nl", 4, ["new supplier"]), /sources/],
] as const)("leaves every live file alone when the last index is %s", async (kind, file, error) => {
  const active = join(live, "de.idx");
  writeFileSync(active, shard("de", 3));
  registry({ de: shard("de"), nl: file }, kind === "corrupt" ? "nl" : undefined);
  await expect(changeTachyon(root, "download", ["de", "nl"])).rejects.toThrow(error);
  expect(readFileSync(active)).toEqual(shard("de", 3));
  expect(existsSync(join(live, ".update"))).toBe(false);
  expect(existsSync(join(live, "nl.idx"))).toBe(false);
});

it("shows a readable backup beside a broken live file and refuses unknown v4 layouts", async () => {
  const active = join(live, "de.idx");
  writeFileSync(active, "truncated");
  writeFileSync(`${active}.previous`, shard("de", 3));
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  expect(tachyonStatus(root)).toBe(false);
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining("de.idx.previous  v3"));
  await changeTachyon(root, "rollback", ["de"]);
  writeFileSync(`${active}.previous`, shard("de", 4, [], 9));
  await expect(changeTachyon(root, "rollback", ["de"])).rejects.toThrow("Unsupported v4 layout");
  expect(readFileSync(active)).toEqual(shard("de", 3));
});

it("refreshes released files only, respecting opt-out, manual replacements and rollback", async () => {
  const env = join(root, ".env");
  writeFileSync(env, "", { mode: 0o600 });
  const refresh = () => changeTachyon(root, "refresh", []);
  const offline = vi.fn(() => {
    throw Error("unexpected network");
  });
  vi.stubGlobal("fetch", offline);
  await refresh();
  const original = shard("lu");
  const active = join(live, "lu.idx");
  writeFileSync(active, original);
  await refresh();
  registry({ lu: original, de: shard("de") });
  await changeTachyon(root, "download", ["lu"]);
  const updated = shard("lu", 4, ["BD-Adresses (CACLR), ACT Luxembourg (CC0)"]);
  writeFileSync(env, "TACHYON_AUTO_REFRESH=false");
  vi.stubGlobal("fetch", offline);
  await refresh();
  expect(offline).not.toHaveBeenCalled();
  writeFileSync(env, "");
  registry({ lu: updated, de: shard("de") });
  writeFileSync(active, shard("lu", 3));
  await refresh();
  expect(readFileSync(active)).toEqual(shard("lu", 3));
  writeFileSync(active, original);
  await refresh();
  expect(readFileSync(active)).toEqual(updated);
  expect(existsSync(join(live, "de.idx"))).toBe(false);
  await changeTachyon(root, "rollback", ["lu"]);
  vi.stubGlobal("fetch", offline);
  await refresh();
  expect(readFileSync(active)).toEqual(original);
  expect(offline).not.toHaveBeenCalled();
});
