import { createHash } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { downloadPlanet, resolvePlanetRelease } from "../src/lib/openfreemap-download";

const run = "20261214_190122_pt";
const digest = createHash("sha256").update("abc").digest("hex");
const release = { run, osmDate: "2026-12-07", bytes: 3, etag: '"abc"', sha256: digest };
let root = "";
afterEach(() => {
  vi.unstubAllGlobals();
  if (root) rmSync(root, { recursive: true, force: true });
});
function range(start: number, body: string) {
  return new Response(body, {
    status: 206,
    headers: { etag: release.etag, "Content-Range": `bytes ${start}-${start + body.length - 1}/3` },
  });
}
it("pins the newest complete planet, ignoring incomplete and regional publications", async () => {
  const lines = ["done", "osm_date", "SHA256SUMS", "tiles.pmtiles"].map(
    (file) => `areas/planet/${run}/${file}`,
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.endsWith("files.txt"))
        return new Response(
          [
            ...lines,
            ...lines.map((x) => x.replace("planet", "monaco")),
            "areas/planet/20261215_000000_pt/tiles.pmtiles",
          ].join("\n"),
        );
      if (url.endsWith("done")) return new Response("");
      if (url.endsWith("osm_date")) return new Response(release.osmDate);
      if (url.endsWith("SHA256SUMS")) return new Response(`${digest}  tiles.pmtiles\n`);
      return range(0, "a");
    }),
  );
  expect(await resolvePlanetRelease()).toEqual(release);
});
it("resumes only a matching range and rejects same-length corruption", async () => {
  root = mkdtempSync(join(tmpdir(), "world-"));
  const path = join(root, "partial");
  writeFileSync(path, "a");
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response("abc"))
    .mockResolvedValueOnce(range(0, "abd"))
    .mockResolvedValueOnce(range(0, "abc"));
  vi.stubGlobal("fetch", fetch);
  await expect(downloadPlanet(release, path)).rejects.toThrow(/range/i);
  expect(readFileSync(path, "utf8")).toBe("");
  await expect(downloadPlanet(release, path)).rejects.toThrow(/SHA/);
  writeFileSync(path, "a");
  await downloadPlanet(release, path);
  expect(readFileSync(path, "utf8")).toBe("abc");
});

it("rotates two versions and holds a failed automatic replacement", async () => {
  const downloads = await import("../src/lib/openfreemap-download");
  const { manageWorld, worldState } = await import("../src/lib/openfreemap");
  root = mkdtempSync(join(tmpdir(), "world-"));
  const live = join(root, "openfreemap/live/planet.pmtiles");
  const current = vi.spyOn(downloads, "resolvePlanetRelease").mockResolvedValue(release);
  vi.spyOn(downloads, "verifyPlanet").mockImplementation(() => {});
  vi.spyOn(downloads, "downloadPlanet").mockImplementation(async (pin, path) => {
    writeFileSync(path, pin === release ? "abc" : pin.osmDate.endsWith("14") ? "def" : "ghi");
  });
  const health = vi.fn().mockResolvedValue(true);
  try {
    await manageWorld(root, "refresh", { health });
    expect(current).not.toHaveBeenCalled();
    await manageWorld(root, "download");
    await manageWorld(root, "activate");
    expect(readFileSync(live, "utf8")).toBe("abc");
    const dir = join(root, "openfreemap");
    const statePath = join(dir, "state.json");
    expect(JSON.parse(readFileSync(statePath, "utf8")).version).toBe(1);
    writeFileSync(statePath, JSON.stringify({ version: 1, ...worldState(root), switching: true }));
    await expect(manageWorld(root, "activate")).rejects.toThrow(/Interrupted/);
    await manageWorld(root, "recover");
    await manageWorld(root, "recover");
    expect(existsSync(join(dir, "publish.tmp"))).toBe(false);
    rmSync(live);
    writeFileSync(live, "external");
    await expect(manageWorld(root, "recover")).rejects.toThrow(/Unmanaged/);
    expect(readFileSync(live, "utf8")).toBe("external");
    rmSync(live);
    linkSync(join(dir, `${digest}.pmtiles`), live);
    const second = {
      ...release,
      run: "20261221_000000_pt",
      osmDate: "2026-12-14",
      sha256: createHash("sha256").update("def").digest("hex"),
    };
    current.mockResolvedValue(second);
    await manageWorld(root, "refresh", { health });
    expect(readFileSync(live, "utf8")).toBe("def");
    expect(worldState(root).other?.kind).toBe("previous");
    current.mockResolvedValue({
      ...release,
      run: "20261228_000000_pt",
      osmDate: "2026-12-21",
      sha256: createHash("sha256").update("ghi").digest("hex"),
    });
    const previous = join(dir, `${digest}.pmtiles`);
    const space = vi.spyOn(downloads, "availableBytes").mockReturnValue(0);
    await expect(manageWorld(root, "refresh", { health })).rejects.toThrow(/space/);
    expect(readFileSync(previous, "utf8")).toBe("abc");
    space.mockReturnValue(9e9);
    writeFileSync(previous, "xyz");
    await expect(manageWorld(root, "refresh", { health })).rejects.toThrow(/verification/);
    expect(readFileSync(previous, "utf8")).toBe("xyz");
    writeFileSync(previous, "abc");
    health.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(manageWorld(root, "refresh", { health })).rejects.toThrow(/restored/);
    expect(readFileSync(live, "utf8")).toBe("def");
    expect(worldState(root).other?.kind).toBe("held");
    await manageWorld(root, "refresh", { health });
    expect(readFileSync(live, "utf8")).toBe("def");
  } finally {
    vi.restoreAllMocks();
  }
});

it.each([true, false])(
  "finishes an interrupted rollback even if the old map is corrupt, published=%s",
  async (published) => {
    const downloads = await import("../src/lib/openfreemap-download");
    const { manageWorld, worldState, worldFile } = await import("../src/lib/openfreemap");
    root = mkdtempSync(join(tmpdir(), "world-"));
    const dir = join(root, "openfreemap");
    const live = join(dir, "live/planet.pmtiles");
    mkdirSync(join(dir, "live"), { recursive: true });
    const bad = { ...release, sha256: createHash("sha256").update("def").digest("hex") };
    writeFileSync(worldFile(root, bad), "bad");
    writeFileSync(worldFile(root, release), "abc");
    linkSync(worldFile(root, published ? release : bad), live);
    writeFileSync(
      join(dir, "state.json"),
      JSON.stringify({
        version: 1,
        active: bad,
        other: { kind: "previous", release },
        switching: true,
      }),
    );
    const verify = vi.spyOn(downloads, "verifyPlanet").mockImplementation(() => {});
    try {
      await manageWorld(root, "recover");
      expect(readFileSync(live, "utf8")).toBe("abc");
      expect(worldState(root).other).toMatchObject({ kind: "held", release: bad });
    } finally {
      verify.mockRestore();
    }
  },
);

it("does not truncate a replacement at a pending download path", async () => {
  const { manageWorld, worldFile } = await import("../src/lib/openfreemap");
  const downloads = await import("../src/lib/openfreemap-download");
  root = mkdtempSync(join(tmpdir(), "world-"));
  const path = worldFile(root, release);
  const resolve = vi.spyOn(downloads, "resolvePlanetRelease").mockResolvedValue(release);
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("abc")));
  try {
    await expect(manageWorld(root, "download")).rejects.toThrow(/range/);
    linkSync(path, join(root, "saved"));
    rmSync(path);
    writeFileSync(path, "xyz");
    await expect(manageWorld(root, "download")).rejects.toThrow(/Unmanaged/);
    expect(readFileSync(path, "utf8")).toBe("xyz");
  } finally {
    resolve.mockRestore();
  }
});

it.each([{}, { version: 2 }])(
  "preserves incompatible receipts during recovery %j",
  async (header) => {
    const { manageWorld, worldState } = await import("../src/lib/openfreemap");
    root = mkdtempSync(join(tmpdir(), "world-"));
    expect(worldState(root)).toEqual({});
    const dir = join(root, "openfreemap"),
      path = join(dir, "state.json");
    mkdirSync(dir);
    const bytes = JSON.stringify({ ...header, active: release, switching: true });
    writeFileSync(path, bytes);
    await expect(manageWorld(root, "recover")).rejects.toThrow(/version/);
    expect(readFileSync(path, "utf8")).toBe(bytes);
  },
);
