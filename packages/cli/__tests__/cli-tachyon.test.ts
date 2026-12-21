import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as downloads from "../src/lib/openfreemap-download";
import { changeTachyon, tachyonStatus } from "../src/lib/tachyon";
import { date, shard } from "./helpers/tachyon";

let root: string;
let live: string;
beforeEach(() => {
  vi.spyOn(downloads, "availableBytes").mockReturnValue(10 * 1024 ** 3);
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

function registry(files: Record<string, Buffer>, corrupt?: string, downloading?: () => void) {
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
  const transfers: Buffer[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.includes("/token?")) return Response.json({ token: "anonymous" });
    if (url.endsWith("/manifests/v4-index")) return Response.json({ layers: [layer] });
    const bytes = blobs.get(url.slice(-64));
    if (!bytes) throw Error("Unexpected request");
    if (bytes !== catalog) {
      downloading?.();
      transfers.push(bytes);
    }
    return new Response(new Uint8Array(bytes));
  });
  return transfers;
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

it("checks all staged bytes before any transfer, counting neither unchanged indexes nor hard-linked backups", async () => {
  writeFileSync(join(root, ".env"), "", { mode: 0o600 });
  const lu = shard("lu");
  const de = shard("de");
  const world = shard("world");
  writeFileSync(join(live, "de.idx"), de);
  const transfers = registry({ de, lu, world });
  const reserve = 5 * 1024 ** 3;
  const space = vi
    .mocked(downloads.availableBytes)
    .mockReturnValue(reserve + lu.length + world.length - 1);
  await expect(changeTachyon(root, "download", ["planet"])).rejects.toThrow(/space/);
  expect(transfers).toEqual([]);
  expect(existsSync(join(live, ".update"))).toBe(false);
  space.mockReturnValue(reserve + lu.length + world.length);
  await changeTachyon(root, "download", ["planet"]);
  expect(transfers).toEqual([lu, world]);

  const updated = shard("lu", 4, ["BD-Adresses (CACLR), ACT Luxembourg (CC0)"]);
  const refreshes = registry({ de, lu: updated, world });
  space.mockReturnValue(reserve + updated.length - 1);
  await expect(changeTachyon(root, "refresh", [])).rejects.toThrow(/space/);
  expect(refreshes).toEqual([]);
  expect(readFileSync(join(live, "lu.idx"))).toEqual(lu);
  space.mockReturnValue(reserve + updated.length);
  await changeTachyon(root, "refresh", []);
  expect(readFileSync(join(live, "lu.idx.previous"))).toEqual(lu);
  expect(refreshes).toEqual([updated]);
});

it.each([{ codes: [] }, { codes: ["planet"] }])(
  "remembers worldwide intent for $codes, keeping rollbacks and custom files intact",
  async ({ codes }) => {
    writeFileSync(join(root, ".env"), "", { mode: 0o600 });
    const initial = { lu: shard("lu"), world: shard("world") };
    registry(initial);
    await changeTachyon(root, "download", codes);
    const updated = {
      ...initial,
      lu: shard("lu", 4, ["BD-Adresses (CACLR), ACT Luxembourg (CC0)"]),
    };
    registry(updated);
    await changeTachyon(root, "refresh", []);
    await changeTachyon(root, "rollback", ["lu"]);
    const custom = shard("de", 3);
    writeFileSync(join(live, "de.idx"), custom);
    const nl = shard("nl");
    const transfers = registry({ ...updated, de: shard("de"), nl });
    await changeTachyon(root, "refresh", []);
    expect(transfers).toEqual([nl]);
    expect(readFileSync(join(live, "nl.idx"))).toEqual(nl);
    expect(readFileSync(join(live, "lu.idx"))).toEqual(initial.lu);
    expect(readFileSync(join(live, "de.idx"))).toEqual(custom);
    expect(existsSync(join(live, "de.idx.sha256"))).toBe(false);
    rmSync(join(live, "nl.idx"));
    await changeTachyon(root, "refresh", []);
    expect(existsSync(join(live, "nl.idx"))).toBe(false);
  },
);

it("never infers worldwide intent from world, a full named set or a planet preview", async () => {
  writeFileSync(join(root, ".env"), "", { mode: 0o600 });
  const initial = { de: shard("de"), world: shard("world") };
  registry(initial);
  await changeTachyon(root, "download", ["de", "world"]);
  const transfers = registry({ ...initial, nl: shard("nl") });
  await changeTachyon(root, "download", ["planet"], true);
  await changeTachyon(root, "refresh", []);
  expect(transfers).toEqual([]);
});

it("defers scheduled downloads during a restore", async () => {
  writeFileSync(join(root, ".env"), "", { mode: 0o600 });
  registry({ de: shard("de") });
  await changeTachyon(root, "download", ["de"]);
  mkdirSync(join(root, "state"));
  writeFileSync(join(root, "state/restore-instance.json"), '{"version":1,"completedAt":null}');
  vi.stubGlobal("fetch", () => {
    throw Error("unexpected network");
  });
  await changeTachyon(root, "refresh", []);
});

it("protects a local build installed while a newly published country is downloading", async () => {
  writeFileSync(join(root, ".env"), "", { mode: 0o600 });
  const initial = { de: shard("de"), world: shard("world") };
  registry(initial);
  await changeTachyon(root, "download", []);
  const custom = shard("nl", 3);
  registry({ ...initial, nl: shard("nl") }, undefined, () =>
    writeFileSync(join(live, "nl.idx"), custom),
  );
  await expect(changeTachyon(root, "refresh", [])).rejects.toThrow(/changed/i);
  expect(readFileSync(join(live, "nl.idx"))).toEqual(custom);
  expect(existsSync(join(live, "nl.idx.sha256"))).toBe(false);
});
