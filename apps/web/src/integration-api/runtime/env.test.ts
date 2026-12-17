import { afterEach, describe, expect, it } from "vitest";
import { buildClientEnv } from "./env";

const originalEnv = { ...process.env };
afterEach(() => {
  process.env = { ...originalEnv };
});

describe("terrain defaults", () => {
  it("uses proxied Mapterhorn only with the self-hosted OpenMapX basemap", () => {
    process.env.NEXT_PUBLIC_STYLE_PROVIDER = "openmapx";
    process.env.NEXT_PUBLIC_TILES_URL = "https://example.test/tiles/data/openmapx.json";
    process.env.NEXT_PUBLIC_API_URL = "https://example.test";
    const env = buildClientEnv();
    expect(env.terrainDemTilejsonUrl).toBe("https://example.test/api/mapterhorn/tiles.json");
    expect(env.terrainDemEncoding).toBe("terrarium");
    expect(env.terrainContourMode).toBe("generated");
    expect(env.terrainDemTileUrlTemplate).toBe(
      "https://example.test/api/mapterhorn/{z}/{x}/{y}.webp",
    );
    expect(env.terrainAttributionUrl).toBe("https://mapterhorn.com/attribution/");
  });

  it("keeps MapTiler DEM and contours for a MapTiler basemap", () => {
    process.env.NEXT_PUBLIC_STYLE_PROVIDER = "maptiler";
    process.env.NEXT_PUBLIC_TILES_URL = "";
    const env = buildClientEnv({
      hostedBasemapProvider: "maptiler",
      maptilerConfigured: true,
      selfHostedTilesUrl: "" as const,
      selfHostedGlyphsUrl: "" as const,
      streetDetailTilesUrl: "" as const,
    });
    expect(env.terrainDemEncoding).toBe("mapbox");
    expect(env.terrainContourMode).toBe("vector");
    expect(env.terrainDemTilejsonUrl).toContain("/api/maptiler/tiles/terrain-rgb-v2/");
  });

  it("uses Mapterhorn when a MapTiler-compatible style is served locally", () => {
    process.env.NEXT_PUBLIC_STYLE_PROVIDER = "maptiler";
    process.env.NEXT_PUBLIC_MAP_STYLE_URL = "https://example.test/tiles";
    expect(buildClientEnv().terrainDemEncoding).toBe("terrarium");
  });

  it("respects an explicit vector contour source", () => {
    process.env.NEXT_PUBLIC_STYLE_PROVIDER = "openmapx";
    process.env.NEXT_PUBLIC_TILES_URL = "https://example.test/tiles/data/openmapx.json";
    process.env.NEXT_PUBLIC_TERRAIN_CONTOUR_TILEJSON_URL = "/local-contours/tiles.json";
    expect(buildClientEnv().terrainContourMode).toBe("vector");
  });

  it("supports locally served Terrarium DEM with generated contours", () => {
    process.env.NEXT_PUBLIC_STYLE_PROVIDER = "openmapx";
    process.env.NEXT_PUBLIC_TILES_URL = "https://example.test/tiles/data/openmapx.json";
    process.env.NEXT_PUBLIC_TERRAIN_DEM_TILEJSON_URL = "/local-dem/tiles.json";
    process.env.NEXT_PUBLIC_TERRAIN_DEM_TILE_URL_TEMPLATE = "/local-dem/{z}/{x}/{y}.webp";
    process.env.NEXT_PUBLIC_TERRAIN_DEM_ENCODING = "terrarium";
    const env = buildClientEnv();
    expect(env.terrainDemTilejsonUrl).toBe("/local-dem/tiles.json");
    expect(env.terrainDemTileUrlTemplate).toBe("/local-dem/{z}/{x}/{y}.webp");
    expect(env.terrainDemEncoding).toBe("terrarium");
    expect(env.terrainContourMode).toBe("generated");
  });

  it("derives generated contours from custom DEM TileJSON without a separate template", () => {
    process.env.NEXT_PUBLIC_TERRAIN_DEM_TILEJSON_URL = "/local-dem/tiles.json";
    expect(buildClientEnv().terrainContourMode).toBe("generated");
  });
});

describe("vector basemap selection", () => {
  const hosted = (provider: "auto" | "openfreemap" | "maptiler", key = false) => ({
    hostedBasemapProvider: provider,
    maptilerConfigured: key,
    selfHostedTilesUrl: "" as const,
    selfHostedGlyphsUrl: "" as const,
    streetDetailTilesUrl: "" as const,
  });

  it("only enables fallback for matching managed tiles and a usable provider", () => {
    const coverage = [
      {
        outer: [
          [
            [0, 0],
            [1, 0],
            [1, 1],
            [0, 0],
          ],
        ],
        exclusions: [],
      },
    ] as const;
    const local = { ...hosted("auto"), selfHostedTilesUrl: "/tiles/data/openmapx.json" as const };
    expect(buildClientEnv(local, {}).basemapFallback).toBeUndefined();
    const enabled = { ...local, fallbackCoverage: coverage };
    expect(buildClientEnv(enabled, {})).toMatchObject({
      basemapProvider: "selfhosted",
      basemapFallback: { provider: "openfreemap", coverage },
    });
    expect(
      buildClientEnv({ ...enabled, maptilerConfigured: true }, {}).basemapFallback?.provider,
    ).toBe("maptiler");
    expect(
      buildClientEnv({ ...enabled, hostedBasemapProvider: "maptiler" }, {}).basemapFallback,
    ).toBeUndefined();
    expect(
      buildClientEnv(enabled, { NEXT_PUBLIC_TILES_URL: "/other.json" }).basemapFallback,
    ).toBeUndefined();
  });

  it("passes the street detail TileJSON through and never derives it from the tiles URL", () => {
    process.env.NEXT_PUBLIC_TILES_URL = "https://local.test/tiles.json";
    expect(buildClientEnv(hosted("auto")).streetDetailTilesUrl).toBe("");
    expect(
      buildClientEnv({ ...hosted("auto"), streetDetailTilesUrl: "/tiles/data/street_detail.json" })
        .streetDetailTilesUrl,
    ).toBe("/tiles/data/street_detail.json");
    expect(buildClientEnv(undefined, {}).streetDetailTilesUrl).toBe("");
  });

  it("defaults to OpenFreeMap with keyless terrain when no key is configured", () => {
    delete process.env.NEXT_PUBLIC_TILES_URL;
    delete process.env.NEXT_PUBLIC_STYLE_PROVIDER;
    delete process.env.NEXT_PUBLIC_MAP_STYLE_URL;
    const env = buildClientEnv(hosted("auto"));
    expect(env.basemapProvider).toBe("openfreemap");
    expect(env.terrainDemTilejsonUrl).toContain("/api/mapterhorn/tiles.json");
    expect(env.terrainContourMode).toBe("generated");
  });

  it("selects MapTiler from the API's effective admin key without exposing it", () => {
    delete process.env.NEXT_PUBLIC_TILES_URL;
    const env = buildClientEnv(hosted("auto", true));
    expect(env.basemapProvider).toBe("maptiler");
    expect(JSON.stringify(env)).not.toContain("maptilerConfigured");
    expect(env.terrainDemEncoding).toBe("mapbox");
  });

  it("honors an explicit OpenFreeMap choice even with a MapTiler key", () => {
    delete process.env.NEXT_PUBLIC_TILES_URL;
    process.env.NEXT_PUBLIC_STYLE_PROVIDER = "maptiler";
    const env = buildClientEnv(hosted("openfreemap", true));
    expect(env.basemapProvider).toBe("openfreemap");
    expect(env.styleProvider).toBe("openmapx");
  });

  it("keeps an explicit MapTiler choice even without a key", () => {
    delete process.env.NEXT_PUBLIC_TILES_URL;
    expect(buildClientEnv(hosted("maptiler")).basemapProvider).toBe("maptiler");
  });

  it("prefers explicit local tiles over every hosted choice and hosted style", () => {
    process.env.NEXT_PUBLIC_TILES_URL = "https://local.test/tiles.json";
    process.env.NEXT_PUBLIC_STYLE_PROVIDER = "maptiler";
    for (const provider of ["auto", "maptiler", "openfreemap"] as const) {
      const env = buildClientEnv(hosted(provider, true));
      expect(env.basemapProvider).toBe("selfhosted");
      expect(env.tilesUrl).toBe("https://local.test/tiles.json");
      expect(env.styleProvider).toBe("openmapx");
    }
  });

  it("uses enabled TileServer GL automatically and keeps local URLs on the web origin with a separate API", () => {
    delete process.env.NEXT_PUBLIC_TILES_URL;
    delete process.env.NEXT_PUBLIC_MAP_STYLE_URL;
    process.env.NEXT_PUBLIC_API_URL = "https://api.test";
    const env = buildClientEnv({
      ...hosted("maptiler", true),
      selfHostedTilesUrl: "/tiles/data/openmapx.json",
      selfHostedGlyphsUrl: "/tiles",
    });
    expect(env.basemapProvider).toBe("selfhosted");
    expect(env.tilesUrl).toBe("/tiles/data/openmapx.json");
    expect(env.mapStyleUrl).toBe("/tiles");
  });
});

describe("managed runtime values", () => {
  it("reads managed values from each server invocation rather than a build-time NEXT_PUBLIC literal", () => {
    expect(
      buildClientEnv(undefined, {
        NEXT_PUBLIC_TRAFFIC_MIN_ZOOM: "8",
        NEXT_PUBLIC_TILES_URL: "/runtime-a/tiles.json",
      }),
    ).toMatchObject({ trafficMinZoom: 8, tilesUrl: "/runtime-a/tiles.json" });
    expect(
      buildClientEnv(undefined, {
        NEXT_PUBLIC_TRAFFIC_MIN_ZOOM: "12",
        NEXT_PUBLIC_TILES_URL: "/runtime-b/tiles.json",
      }),
    ).toMatchObject({ trafficMinZoom: 12, tilesUrl: "/runtime-b/tiles.json" });
  });
  it.each([undefined, "", "1.5", "25", "-1", "NaN", "Infinity", "8junk"])(
    "omits invalid raster minimum zoom %s",
    (value) => {
      expect(buildClientEnv(undefined, { NEXT_PUBLIC_TRAFFIC_MIN_ZOOM: value })).not.toHaveProperty(
        "trafficMinZoom",
      );
    },
  );
  it("preserves same-origin URL defaults and rejects unsafe runtime URL overrides", () => {
    expect(
      buildClientEnv(undefined, {
        NEXT_PUBLIC_TERRAIN_DEM_TILEJSON_URL: "/local-dem/tiles.json",
        NEXT_PUBLIC_MAP_STYLE_URL: "/tiles",
        NEXT_PUBLIC_TRAFFIC_TILE_URL_TEMPLATE: "/traffic/{z}/{x}/{y}.png",
      }),
    ).toMatchObject({
      terrainDemTilejsonUrl: "/local-dem/tiles.json",
      mapStyleUrl: "/tiles",
      trafficTileUrlTemplate: "/traffic/{z}/{x}/{y}.png",
    });
    const env = buildClientEnv(undefined, {
      NEXT_PUBLIC_TERRAIN_DEM_TILEJSON_URL: "//evil.test/tiles.json",
      NEXT_PUBLIC_MAP_STYLE_URL: "https://u:p@evil.test/tiles",
      NEXT_PUBLIC_TRAFFIC_TILE_URL_TEMPLATE: "/x/{arbitrary}",
    });
    expect(env.mapStyleUrl).toBe("");
    expect(env.terrainDemTilejsonUrl).toContain("/api/mapterhorn/tiles.json");
    expect(env.trafficTileUrlTemplate).toBe("/api/traffic/flow/{z}/{x}/{y}.png");
  });
});
