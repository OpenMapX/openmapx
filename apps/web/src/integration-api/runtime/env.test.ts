import { describe, expect, it } from "vitest";
import { buildClientEnv, withdrawHostedSources } from "./env";

const online = {
  hostedBasemapProvider: "openfreemap",
  onlineVectors: true,
  localQueriesOnly: false,
  imagery: { available: false, reason: "unconfigured" },
  terrain: { available: false, reason: "unqualified" },
  contours: { available: false, reason: "unqualified" },
  selfHostedTilesUrl: "",
  selfHostedGlyphsUrl: "",
  streetDetailTilesUrl: "",
} as const;

describe("independent map grants", () => {
  it.each(["auto", "maptiler", "openfreemap"] as const)(
    "never activates a provider from %s or its key alone",
    (provider) => {
      const env = buildClientEnv(
        { ...online, onlineVectors: false, hostedBasemapProvider: provider },
        { MAPTILER_API_KEY: "secret", NEXT_PUBLIC_STYLE_PROVIDER: "maptiler" },
      );
      expect(env).toMatchObject({
        basemapProvider: "selfhosted",
        mapStyleUrl: "/tiles",
        basemapUnavailable: "unconfigured",
      });
      expect(JSON.stringify(env)).not.toContain("secret");
    },
  );
  it("uses OpenFreeMap solely for approved online vectors and fonts", () => {
    const env = buildClientEnv(online, { MAPTILER_API_KEY: "secret" });
    expect(env).toMatchObject({
      basemapProvider: "openfreemap",
      tilesUrl: "",
      terrainDemTilejsonUrl: "",
      terrainContourTilejsonUrl: "",
      imagery: { available: false },
    });
  });
  it("stays local on bootstrap failure and rejects unverified browser destinations", () => {
    const runtime = {
      NEXT_PUBLIC_MAP_STYLE_URL: "https://other.test",
      NEXT_PUBLIC_TILES_URL: "https://other.test/data.json",
      NEXT_PUBLIC_TERRAIN_DEM_TILEJSON_URL: "https://other.test/terrain",
      NEXT_PUBLIC_TRAFFIC_TILE_URL_TEMPLATE: "https://other.test/traffic",
      NEXT_PUBLIC_CYCLOSM_TILE_URL_TEMPLATE: "https://other.test/cycling",
      NEXT_PUBLIC_MARTIN_URL: "https://other.test/martin",
    };
    for (const config of [undefined, { ...online, localQueriesOnly: true }]) {
      const env = buildClientEnv(config, runtime);
      expect(env).toMatchObject({
        basemapProvider: "selfhosted",
        mapStyleUrl: "/tiles",
        terrainDemTilejsonUrl: "",
        cyclOsmTileUrlTemplate: "",
        trafficTileUrlTemplate: "",
      });
      expect(JSON.stringify(env)).not.toContain("other.test");
    }
  });
  it("only enables fallback for matching managed tiles and explicit online access", () => {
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
    const local = {
      ...online,
      selfHostedTilesUrl: "/tiles/data/openmapx.json",
      fallbackCoverage: coverage,
      fallbackRevision: "b".repeat(64),
      fallbackExpiresAt: Date.now() + 60_000,
    } as const;
    expect(buildClientEnv(local, {})).toMatchObject({
      basemapProvider: "selfhosted",
      basemapFallback: { provider: "openfreemap", coverage },
    });
    expect(
      buildClientEnv({ ...local, localQueriesOnly: true }, {}).basemapFallback,
    ).toBeUndefined();
    expect(buildClientEnv({ ...local, onlineVectors: false }, {}).basemapFallback).toBeUndefined();
    expect(
      buildClientEnv(local, { NEXT_PUBLIC_TILES_URL: "/other.json" }).basemapFallback,
    ).toBeUndefined();
  });
  it("withdraws exactly what a configuration without hosted access would omit", () => {
    const imagery = {
      available: true,
      revision: "a".repeat(24),
      id: "aerial",
      credit: "Survey",
      bounds: [6, 50, 8, 52] as [number, number, number, number],
      tileSize: 256,
      maxZoom: 19,
    } as const;
    const fallback = {
      fallbackCoverage: [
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
      ],
      fallbackRevision: "b".repeat(64),
      fallbackExpiresAt: Date.now() + 60_000,
    } as const;
    const local = { ...online, selfHostedTilesUrl: "/tiles/data/openmapx.json" } as const;
    const configs = [
      online,
      { ...local, ...fallback },
      { ...local, onlineVectors: false, imagery: { ...imagery, endpoint: "operator" } },
      { ...online, imagery: { ...imagery, endpoint: "maptiler" } },
      {
        ...online,
        selfHostedTilesUrl: "/tiles/data/world.json",
        streetDetailTilesUrl: "/tiles/data/street_detail.json",
      },
    ] as const;
    for (const config of configs) {
      const { fallbackCoverage, fallbackRevision, fallbackExpiresAt, ...rest } = {
        fallbackCoverage: undefined,
        fallbackRevision: undefined,
        fallbackExpiresAt: undefined,
        ...config,
      };
      const withdrawn = withdrawHostedSources(buildClientEnv(config, {}));
      const omitted = buildClientEnv({ ...rest, onlineVectors: false, localQueriesOnly: true }, {});
      // Only the reason differs: the base map was set up.
      if (omitted.basemapUnavailable) omitted.basemapUnavailable = "unconfirmed";
      expect(JSON.parse(JSON.stringify(withdrawn))).toEqual(JSON.parse(JSON.stringify(omitted)));
      expect(withdrawHostedSources(withdrawn)).toEqual(withdrawn);
    }
  });
  it("keeps street detail and glyphs on the web origin with a separate API", () => {
    const env = buildClientEnv(
      {
        ...online,
        selfHostedTilesUrl: "/tiles/data/world.json",
        selfHostedGlyphsUrl: "/tiles",
        streetDetailTilesUrl: "/tiles/data/street_detail.json",
      },
      { NEXT_PUBLIC_API_URL: "https://api.test/", NEXT_PUBLIC_TRAFFIC_MIN_ZOOM: "8" },
    );
    expect(env).toMatchObject({
      basemapProvider: "selfhosted",
      mapStyleUrl: "/tiles",
      tilesUrl: "/tiles/data/world.json",
      streetDetailTilesUrl: "/tiles/data/street_detail.json",
      trafficMinZoom: 8,
    });
  });
  it.each([undefined, "", "1.5", "25", "-1", "NaN", "Infinity", "8junk"])(
    "omits invalid raster minimum zoom %s",
    (value) => {
      expect(buildClientEnv(undefined, { NEXT_PUBLIC_TRAFFIC_MIN_ZOOM: value })).not.toHaveProperty(
        "trafficMinZoom",
      );
    },
  );
});
