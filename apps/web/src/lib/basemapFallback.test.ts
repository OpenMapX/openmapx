import type { Map as MapLibreMap } from "maplibre-gl";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NativeBasemapCandidate } from "@/integration-api/overlay/nativeBasemap";
import { buildClientEnv } from "@/integration-api/runtime/env";
import { MAPTILER_ATTRIBUTION, OPENFREEMAP_ATTRIBUTION } from "./baseMapAttributions";
import { createBasemapFallback, usesHostedTile } from "./basemapFallback";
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
  it("keeps local detail on the edge, including a strip crossing between corners", () => {
    expect(usesHostedTile(coverage, berlin)).toBe(false);
    expect(usesHostedTile(coverage, tokyo)).toBe(true);
    expect(usesHostedTile(coverage, border)).toBe(false);
    expect(usesHostedTile(rectangle(5, 47, 5.1, 56), border)).toBe(false);
    expect(usesHostedTile([], tokyo)).toBe(false);
  });
  it("uses hosted overviews through z7 for partial tiles, including the world", () => {
    expect(usesHostedTile(coverage, { z: 0, x: 0, y: 0 })).toBe(true);
    expect(usesHostedTile(coverage, { z: 7, x: 65, y: 41 })).toBe(true);
    expect(usesHostedTile(coverage, { z: 7, x: 68, y: 41 })).toBe(false);
  });
  it("keeps both sides of the antimeridian distinct", () => {
    const east = rectangle(178, -5, 180, 5);
    expect(usesHostedTile(east, { z: 8, x: 255, y: 128 })).toBe(false);
    expect(usesHostedTile(east, { z: 8, x: 0, y: 128 })).toBe(true);
  });
});

const local = "/tiles/data/openmapx.json";
const ofm = "https://tiles.openfreemap.org/planet";
const proxy = "/api/maptiler/tiles/v3-openmaptiles/tiles.json";
function setup(provider: "maptiler" | "openfreemap" = "openfreemap") {
  const env = buildClientEnv(
    {
      hostedBasemapProvider: provider,
      maptilerConfigured: true,
      selfHostedTilesUrl: local,
      selfHostedGlyphsUrl: "/tiles",
      streetDetailTilesUrl: "",
      fallbackCoverage: coverage,
    },
    {},
  );
  const fallback = createBasemapFallback(env);
  if (!fallback) throw new Error("Missing fallback");
  const addProtocol = vi.fn<MapLibreRuntime["addProtocol"]>();
  const removeProtocol = vi.fn();
  const cleanup = fallback.register({ addProtocol, removeProtocol });
  const registration = addProtocol.mock.calls[0];
  if (!registration) throw new Error("Missing protocol");
  const [scheme, handler] = registration;
  const tile = ({ z, x, y }: typeof berlin) =>
    handler({ url: `${scheme}://tiles/${z}/${x}/${y}` }, new AbortController());
  const candidate: NativeBasemapCandidate = {
    style: { version: 8, layers: [], sources: { openmaptiles: { type: "vector", url: local } } },
    offline: false,
    sourceContributors: {},
    styleContributors: [],
  };
  const fetchMock = vi.fn(async (url: string) => {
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
afterEach(() => vi.unstubAllGlobals());

describe("online basemap protocol", () => {
  it("loads each TileJSON lazily, fetches one payload per tile and unregisters", async () => {
    const { tile, fetchMock, cleanup, removeProtocol, scheme } = setup();
    await Promise.all([tile(berlin), tile(border)]);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      local,
      "/tiles/data/openmapx/8/137/83.pbf",
      "/tiles/data/openmapx/8/131/83.pbf",
    ]);
    await tile(tokyo);
    expect(fetchMock.mock.calls.slice(3).map(([url]) => url)).toEqual([
      ofm,
      `${ofm}/8/227/100.pbf`,
    ]);
    cleanup();
    expect(removeProtocol).toHaveBeenCalledWith(scheme);
  });
  it("keeps MapTiler behind the API", async () => {
    const { tile, fetchMock } = setup("maptiler");
    await tile(tokyo);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      proxy,
      "/api/maptiler/tiles/v3-openmaptiles/8/227/100.pbf",
    ]);
  });
  it("never tries the hosted service on local failure or a foreign tile template", async () => {
    const { tile, fetchMock } = setup();
    fetchMock
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ tiles: [`${ofm}/{z}/{x}/{y}.pbf`] }));
    await expect(tile(berlin)).rejects.toThrow("503");
    await expect(tile(berlin)).rejects.toThrow("Invalid basemap");
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([local, local]);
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
      visible.pop();
      expect(fallback.contributors(map)).toEqual([]);
      visible.push({ canonical: tokyo });
      manager.used = false;
      expect(fallback.contributors(map)).toEqual([]);
    },
  );
});
