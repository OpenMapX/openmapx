import type { Map as MapLibreMap } from "maplibre-gl";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NativeBasemapCandidate } from "@/integration-api/overlay/nativeBasemap";
import { buildClientEnv } from "@/integration-api/runtime/env";
import { MAPTILER_ATTRIBUTION, OPENFREEMAP_ATTRIBUTION } from "./baseMapAttributions";
import { createBasemapFallback, hostedTileSelector } from "./basemapFallback";
import type { MapLibreRuntime } from "./maplibreRuntime";

function rectangle(w: number, s: number, e: number, n: number) {
  return [
    {
      outer: [
        [
          [w, s],
          [e, s],
          [e, n],
          [w, n],
          [w, s],
        ],
      ],
      exclusions: [],
    },
  ] as const;
}
const coverage = rectangle(5, 47, 16, 56);
const berlin = { z: 8, x: 137, y: 83 };
const tokyo = { z: 8, x: 227, y: 100 };
const border = { z: 8, x: 131, y: 83 };

describe("regional basemap tile selection", () => {
  const hosted = hostedTileSelector(coverage);
  it("uses local tiles only when the entire tile is covered", () => {
    expect(hosted(berlin)).toBe(false);
    expect(hosted(tokyo)).toBe(true);
    expect(hosted(border)).toBe(true);
    expect(hostedTileSelector(rectangle(5, 47, 5.1, 56))(border)).toBe(true);
    expect(hostedTileSelector([])(tokyo)).toBe(false);
  });
  it("uses the same rule for overviews, including the world", () => {
    expect(hosted({ z: 0, x: 0, y: 0 })).toBe(true);
    expect(hosted({ z: 7, x: 65, y: 41 })).toBe(true);
    expect(hosted({ z: 7, x: 68, y: 41 })).toBe(false);
  });
  it("routes every tile around a sub-tile extract to the host through z14", () => {
    const tiny = hostedTileSelector(rectangle(7.43, 43.73, 7.44, 43.735));
    for (let z = 8; z <= 14; z++) {
      const x = 8530 >> (14 - z),
        y = 5974 >> (14 - z);
      for (const dx of [-1, 0, 1])
        for (const dy of [-1, 0, 1]) expect(tiny({ z, x: x + dx, y: y + dy })).toBe(true);
    }
  });
  it("skips distant envelopes and reuses a decision for overzoomed descendants", () => {
    const [polygon] = rectangle(5, 47, 16, 56);
    const read = vi.fn(() => polygon.outer);
    const decide = hostedTileSelector([
      {
        get outer() {
          return read();
        },
        exclusions: [],
      },
    ]);
    read.mockClear();
    expect(decide(tokyo)).toBe(true);
    expect(read).not.toHaveBeenCalled();
    expect(decide({ z: 14, x: 8420, y: 5375 })).toBe(false);
    expect(read).toHaveBeenCalled();
    read.mockClear();
    expect(decide({ z: 16, x: 33680, y: 21500 })).toBe(false);
    expect(read).not.toHaveBeenCalled();
  });
  it("keeps both sides of the antimeridian distinct", () => {
    const east = rectangle(178, -5, 180, 5);
    expect(hostedTileSelector(east)({ z: 8, x: 255, y: 128 })).toBe(false);
    expect(hostedTileSelector(east)({ z: 8, x: 0, y: 128 })).toBe(true);
  });
});

const revision = "/api/map-config/revision";
const checkedAt = Date.now();
const proof = { revision: "b".repeat(64), checkedAt, expiresAt: checkedAt + 60_000 };
const local = "/tiles/data/openmapx.json";
const ofm = "https://tiles.openfreemap.org/planet";
const proxy = "/api/maptiler/tiles/v3-openmaptiles/tiles.json";
function setup(provider: "maptiler" | "openfreemap" = "openfreemap") {
  const env = buildClientEnv(
    {
      hostedBasemapProvider: provider,
      onlineVectors: true,
      localQueriesOnly: false,
      imagery: { available: false, reason: "unconfigured" },
      terrain: { available: false, reason: "unqualified" },
      contours: { available: false, reason: "unqualified" },
      selfHostedTilesUrl: local,
      selfHostedGlyphsUrl: "/tiles",
      streetDetailTilesUrl: "",
      fallbackCoverage: coverage,
      fallbackRevision: proof.revision,
      fallbackExpiresAt: proof.expiresAt,
    },
    {},
  );
  // Exercise the alternate transport as a fixture only, outside its eligibility policy.
  if (provider === "maptiler") env.basemapFallback = { provider, coverage, ...proof };
  const fallback = createBasemapFallback(env);
  if (!fallback) throw new Error("Missing fallback");
  const addProtocol = vi.fn<MapLibreRuntime["addProtocol"]>();
  const removeProtocol = vi.fn();
  const cleanup = fallback.register({ addProtocol, removeProtocol });
  const registration = addProtocol.mock.calls[0];
  if (!registration) throw new Error("Missing protocol");
  const [scheme, handler] = registration;
  const tile = ({ z, x, y }: typeof berlin, controller = new AbortController()) =>
    handler({ url: `${scheme}://tiles/${z}/${x}/${y}` }, controller);
  const candidate: NativeBasemapCandidate = {
    style: { version: 8, layers: [], sources: { openmaptiles: { type: "vector", url: local } } },
    offline: false,
    sourceContributors: {},
    styleContributors: [],
  };
  const fetchMock = vi.fn(async (url: string) => {
    if (url === revision) return Response.json(proof);
    const base =
      url === local
        ? "/tiles/data/openmapx"
        : url === ofm
          ? ofm
          : url === proxy
            ? "/api/maptiler/tiles/v3-openmaptiles"
            : undefined;
    return base ? Response.json({ tiles: [`${base}/{z}/{x}/{y}.pbf`] }) : new Response("tile");
  });
  vi.stubGlobal("fetch", fetchMock);
  return { fallback, scheme, tile, candidate, fetchMock, cleanup, removeProtocol };
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("online basemap protocol", () => {
  it.each([-5, 5])("uses server expiry with a device clock skew of %i minutes", async (skew) => {
    vi.spyOn(Date, "now").mockReturnValue(checkedAt + skew * 60_000);
    const { tile, fetchMock } = setup();
    await tile(tokyo);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      revision,
      ofm,
      revision,
      `${ofm}/8/227/100.pbf`,
    ]);
    fetchMock.mockResolvedValueOnce(Response.json({ ...proof, expiresAt: checkedAt }));
    expect((await tile(tokyo)).data).toEqual(new ArrayBuffer(0));
    expect(fetchMock.mock.calls.slice(4).map(([url]) => url)).toEqual([revision]);
  });
  it("rejects a proof that expires while the response is pending", async () => {
    const { tile, fetchMock } = setup();
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    fetchMock.mockImplementationOnce(async () => {
      now.mockReturnValue(61_000);
      return Response.json(proof);
    });
    expect((await tile(tokyo)).data).toEqual(new ArrayBuffer(0));
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([revision]);
  });
  it("loads each TileJSON lazily, fetches one payload per tile and unregisters", async () => {
    const { tile, fetchMock, cleanup, removeProtocol, scheme } = setup();
    await Promise.all([tile(berlin), tile({ ...berlin, x: 138 })]);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      local,
      "/tiles/data/openmapx/8/137/83.pbf",
      "/tiles/data/openmapx/8/138/83.pbf",
    ]);
    await tile(tokyo);
    expect(fetchMock.mock.calls.slice(3).map(([url]) => url)).toEqual([
      revision,
      ofm,
      revision,
      `${ofm}/8/227/100.pbf`,
    ]);
    cleanup();
    expect(removeProtocol).toHaveBeenCalledWith(scheme);
  });
  it("keeps MapTiler behind the API", async () => {
    const { tile, fetchMock } = setup("maptiler");
    await tile(tokyo);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      revision,
      proxy,
      revision,
      "/api/maptiler/tiles/v3-openmaptiles/8/227/100.pbf",
    ]);
  });
  it("never tries the hosted service on local failure or a foreign tile template", async () => {
    const { tile, fetchMock } = setup();
    fetchMock
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ tiles: [`${ofm}/{z}/{x}/{y}.pbf`] }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (let i = 0; i < 2; i++) expect((await tile(berlin)).data).toEqual(new ArrayBuffer(0));
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([local, local]);
  });
  it("propagates cancellation and hosted errors", async () => {
    const { tile, fetchMock } = setup();
    const controller = new AbortController();
    controller.abort();
    await expect(tile(berlin, controller)).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock
      .mockResolvedValueOnce(Response.json(proof))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(tile(tokyo)).rejects.toThrow("503");
  });
  it("retains a missing local child in MapLibre instead of acquiring its hosted parent", async () => {
    const root = "../../node_modules/maplibre-gl/src/tile/";
    const [{ TileManager }, { Tile }, { OverscaledTileID }] = await Promise.all([
      import(`${root}tile_manager.ts`),
      import(`${root}tile.ts`),
      import(`${root}tile_id.ts`),
    ]);
    const { tile, fetchMock } = setup();
    // x138 fits but its sibling x139 crosses 16 E.
    const child = new OverscaledTileID(8, 0, 8, 138, 83);
    const parent = child.scaledTo(7);
    expect(hostedTileSelector(coverage)(child.canonical)).toBe(false);
    expect(hostedTileSelector(coverage)(parent.canonical)).toBe(true);
    fetchMock
      .mockResolvedValueOnce(Response.json({ tiles: ["/local/{z}/{x}/{y}"] }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    const payload = await tile(child.canonical);
    expect(payload.data).toEqual(new ArrayBuffer(0));
    const loaded = new Tile(child, 512);
    const { VectorTileWorkerSource } = await import(
      `${root}../source/vector_tile_worker_source.ts`
    );
    const decoded = VectorTileWorkerSource.prototype.loadVectorTile({}, payload.data);
    expect(Object.keys(decoded.vectorTile.layers)).toEqual([]);
    loaded.loadVectorData({ rawTileData: decoded.rawData, buckets: [] }, {});
    const add = vi.fn((id) => (id.key === child.key ? loaded : new Tile(id, 512)));
    const manager = Object.assign(Object.create(TileManager.prototype), {
      _source: { minzoom: 7 },
      _addTile: add,
      getTile: () => undefined,
      _inViewTiles: { getAllTiles: () => [loaded], getTileById: () => loaded },
      _outOfViewCache: { getChildren: () => [] },
    });
    expect(Object.keys(manager._updateRetainedTiles([child], 8))).toEqual([child.key]);
    expect(add).toHaveBeenCalledTimes(1);
    // Control: an error makes the same installed engine acquire the parent.
    loaded.state = "errored";
    manager._updateRetainedTiles([child], 8);
    expect(add).toHaveBeenLastCalledWith(parent);
  });
  it("leaves offline styles and their PMTiles protocol alone", () => {
    const { candidate, fallback, fetchMock } = setup();
    candidate.offline = true;
    fallback.apply(candidate);
    expect(candidate.style.sources.openmaptiles).toHaveProperty("url", local);
    const archive = { type: "vector", tiles: ["pmtiles://offline/id/{z}/{x}/{y}"] } as const;
    candidate.style.sources.openmaptiles = { ...archive, tiles: [...archive.tiles] };
    fallback.apply(candidate);
    expect(candidate.style.sources.openmaptiles).toEqual(archive);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it.each([
    ["openfreemap", OPENFREEMAP_ATTRIBUTION],
    ["maptiler", MAPTILER_ATTRIBUTION],
  ] as const)(
    "credits %s only while the installed source has visible hosted data",
    (provider, credit) => {
      const { candidate, fallback } = setup(provider);
      fallback.apply(candidate);
      const source = candidate.style.sources.openmaptiles;
      const visible = [{ canonical: berlin }];
      let loaded = false;
      const manager = {
        used: true,
        getSource: () => source,
        getVisibleCoordinates: () => visible,
        getTile: ({ canonical }: (typeof visible)[number]) => ({
          hasData: () => canonical === berlin || loaded,
          latestFeatureIndex: { rawTileData: new Uint8Array([1]) },
        }),
      };
      const map = {
        style: { tileManagers: { openmaptiles: manager } },
        getSource: () => source,
      } as unknown as MapLibreMap;
      expect(fallback.contributors(map)).toEqual([]);
      visible.push({ canonical: tokyo });
      expect(fallback.contributors(map)).toEqual([]);
      loaded = true;
      expect(fallback.contributors(map)).toEqual([credit]);
      // The z16 child lies east of 5 E, but its z14 parent crosses 5 E.
      visible[1] = { canonical: { z: 16, x: 33679, y: 21500 } };
      expect(fallback.contributors(map)).toEqual([credit]);
      visible[1] = { canonical: { z: 16, x: 33680, y: 21500 } };
      expect(fallback.contributors(map)).toEqual([]);
      visible.pop();
      expect(fallback.contributors(map)).toEqual([]);
      visible.push({ canonical: tokyo });
      manager.used = false;
      expect(fallback.contributors(map)).toEqual([]);
    },
  );
});

it("checks each viewport group once, before TileJSON and again before dispatch", async () => {
  const { tile, fetchMock } = setup();
  const pan = () =>
    Promise.all(Array.from({ length: 10 }, (_, i) => tile({ ...tokyo, x: 220 + i })));
  await pan();
  const probes = () => fetchMock.mock.calls.filter(([url]) => url === revision).length;
  expect(probes()).toBe(2);
  await pan();
  expect(probes()).toBe(3);
  const transfers = () => fetchMock.mock.calls.filter(([url]) => url.startsWith(ofm)).length;
  expect(transfers()).toBe(21);
  fetchMock.mockResolvedValueOnce(Response.json({ revision: null, expiresAt: 0 }));
  await pan();
  expect(probes()).toBe(4);
  expect(transfers()).toBe(21);
});
it("blocks activation during TileJSON and cancels outstanding style work", async () => {
  const { tile, fetchMock, cleanup } = setup();
  fetchMock
    .mockResolvedValueOnce(Response.json(proof))
    .mockResolvedValueOnce(Response.json({ tiles: [`${ofm}/{z}/{x}/{y}.pbf`] }))
    .mockResolvedValueOnce(Response.json({ ...proof, revision: "c".repeat(64) }));
  expect((await tile(tokyo)).data).toEqual(new ArrayBuffer(0));
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([revision, ofm, revision]);
  const pending = tile(tokyo);
  cleanup();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(fetchMock).toHaveBeenCalledTimes(3);
});
