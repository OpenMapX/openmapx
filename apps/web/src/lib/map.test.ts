import type { MapConfig } from "@openmapx/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildClientEnv } from "@/integration-api/runtime/env";
import { baseMapVectorCredits, loadOpenMapXStyle } from "./map";

const config: MapConfig = {
  hostedBasemapProvider: "openfreemap" as const,
  onlineVectors: true,
  localQueriesOnly: false,
  imagery: { available: false, reason: "unconfigured" },
  terrain: { available: false, reason: "unqualified" },
  contours: { available: false, reason: "unqualified" },
  selfHostedTilesUrl: "",
  selfHostedGlyphsUrl: "",
  streetDetailTilesUrl: "",
};
const originalEnv = { ...process.env };
afterEach(() => {
  vi.unstubAllGlobals();
  process.env = { ...originalEnv };
});

describe("hosted vector assets", () => {
  it("passes the offline download signal to the style request", async () => {
    const fetcher = vi.fn(async () => Response.json({ sources: { openmaptiles: {} } }));
    vi.stubGlobal("fetch", fetcher);
    const { signal } = new AbortController();
    await loadOpenMapXStyle(buildClientEnv(config), "light", undefined, signal);
    expect(fetcher).toHaveBeenCalledWith("/styles/openmapx-streets.json", { signal });
  });

  it.each(["light", "dark"] as const)(
    "loads the owned %s style with keyless OpenFreeMap tiles and glyphs",
    async (variant) => {
      process.env.NEXT_PUBLIC_TILES_URL = "";
      process.env.NEXT_PUBLIC_MAP_STYLE_URL = "";
      vi.stubGlobal("fetch", async () =>
        Response.json({ version: 8, sources: { openmaptiles: { type: "vector" } }, layers: [] }),
      );
      const env = buildClientEnv(config);
      const style = await loadOpenMapXStyle(env, variant);
      expect(style.sources).toEqual({
        openmaptiles: {
          type: "vector",
          url: "https://tiles.openfreemap.org/planet",
          attribution: "",
        },
      });
      expect(style.glyphs).toBe("https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf");
      expect(style.sprite).toContain("/styles/sprite");
      expect(Object.keys(style["font-faces"] as Record<string, unknown>)).toEqual([
        "Noto Sans Regular",
        "Noto Sans Bold",
        "Noto Sans Italic",
      ]);
      expect(baseMapVectorCredits(env).map((credit) => credit.sourceId)).toEqual([
        "openstreetmap",
        "openmaptiles",
        "openfreemap",
      ]);
    },
  );

  it("uses only managed local tiles and fonts, including with a missing glyph base", async () => {
    process.env.NEXT_PUBLIC_TILES_URL = "https://local.test/data/openmapx.json";
    process.env.NEXT_PUBLIC_MAP_STYLE_URL = "https://local.test/";
    vi.stubGlobal("fetch", async () => Response.json({ sources: { openmaptiles: {} } }));
    const env = buildClientEnv({ ...config, selfHostedTilesUrl: "/tiles/data/openmapx.json" });
    const style = await loadOpenMapXStyle({ ...env, mapStyleUrl: "" });
    expect(style.sources).toMatchObject({
      openmaptiles: { url: "/tiles/data/openmapx.json" },
    });
    expect(style.glyphs).toBe("/tiles/fonts/{fontstack}/{range}.pbf");
    expect(baseMapVectorCredits(env).map((credit) => credit.sourceId)).toEqual([
      "openstreetmap",
      "openmaptiles",
    ]);
  });
});

it("credits the local world source without selecting a hosted provider", () => {
  const env = buildClientEnv(
    { ...config, selfHostedTilesUrl: "/tiles/data/world.json", selfHostedGlyphsUrl: "/tiles" },
    {},
  );
  expect(env.basemapProvider).toBe("selfhosted");
  expect(baseMapVectorCredits(env).map((x) => x.name)).toContain("OpenFreeMap");
});

it("keeps local-only and failed bootstrap styles free of hosted resources", async () => {
  const fetcher = vi.fn(async (_url: string, _init?: RequestInit) =>
    Response.json({ version: 8, sources: { openmaptiles: { type: "vector" } }, layers: [] }),
  );
  vi.stubGlobal("fetch", fetcher);
  for (const settings of [undefined, { ...config, localQueriesOnly: true }]) {
    const env = buildClientEnv(settings, {
      MAPTILER_API_KEY: "secret",
      BASEMAP_PROVIDER: "openfreemap",
    });
    const style = await loadOpenMapXStyle(env);
    expect(style.glyphs).toBe("/tiles/fonts/{fontstack}/{range}.pbf");
    expect(style.sources).toMatchObject({ openmaptiles: { url: "/tiles/data/openmapx.json" } });
    expect(JSON.stringify(style)).not.toMatch(/openfreemap|maptiler|mapterhorn/i);
  }
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    "/styles/openmapx-streets.json",
    "/styles/openmapx-streets.json",
  ]);
});
