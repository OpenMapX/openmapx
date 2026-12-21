import { mapConfigSchema } from "@openmapx/core/map-config";
import { getOsmQueryEngineState } from "@openmapx/core/utils/osm-query-state";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { approvalCode } from "../../services/provider-policy";
import { SETTING_DEFS } from "../../services/setting-defs.js";

const state = vi.hoisted(() => ({
  rows: [] as { key: string; value: unknown }[],
  secrets: {} as Record<string, string>,
  local: false,
  fail: false,
  reads: 0,
  datasets: null as { basemap: boolean; streetDetail: boolean } | null,
}));
vi.mock("../../services/settings.js", () => {
  const defaults: Record<string, unknown> = {
    "dataUse.localQueriesOnly": false,
    "basemap.provider": "auto",
    "maptiler.apiKey": "",
  };
  const envNames: Record<string, string> = {
    "basemap.provider": "BASEMAP_PROVIDER",
    "maptiler.apiKey": "MAPTILER_API_KEY",
  };
  const resolveSetting = async (key: string, options: { database?: null } = {}) => {
    const env = process.env[envNames[key] ?? ""]?.trim();
    if (env) {
      if (key === "basemap.provider" && !["auto", "openfreemap", "maptiler"].includes(env))
        throw new Error("BASEMAP_PROVIDER is invalid");
      return env;
    }
    if (options.database === null) return defaults[key];
    state.reads++;
    if (state.fail) throw new Error("unavailable");
    return state.secrets[key] ?? state.rows.find((row) => row.key === key)?.value ?? defaults[key];
  };
  return {
    resolveSetting,
    SecretSettingUnreadableError: class extends Error {},
    async resolveSettingValues(keys: string[]) {
      return Object.fromEntries(
        await Promise.all(keys.map(async (key) => [key, await resolveSetting(key)])),
      );
    },
  };
});
vi.mock("../../services/service-registry.js", () => ({
  serviceUrl: () => (state.local ? "http://tileserver:8080" : null),
}));
vi.mock("../../services/tileserver-datasets.js", () => ({
  tileserverDatasets: async () => (state.local ? state.datasets : null),
}));

import {
  COVERAGE_REFRESH_MS,
  refreshOsmQueryEngineCoverage,
} from "../../services/osm-query-engine-state.js";
import { invalidateMapSettings } from "../../utils/map-settings.js";
import { mapConfigRoute } from "../map-config.js";

afterEach(async () => {
  vi.useRealTimers();
  await refreshOsmQueryEngineCoverage(console, async () => []);
  state.rows = [];
  state.secrets = {};
  state.local = false;
  state.fail = false;
  state.reads = 0;
  state.datasets = null;
  invalidateMapSettings();
  vi.unstubAllEnvs();
});
async function request() {
  const app = Fastify();
  await app.register(mapConfigRoute);
  const res = await app.inject("/map-config");
  await app.close();
  return res;
}

describe("public map configuration", () => {
  const approved = [
    { key: "basemap.provider", value: "openfreemap" },
    { key: "basemap.onlineApproved", value: true },
  ];
  const ring = (w: number, e: number): [number, number][] => [
    [w, 47],
    [e, 47],
    [e, 56],
    [w, 56],
    [w, 47],
  ];
  const boundary = { outer: [ring(5, 16)], exclusions: [] };
  async function localExtract(outer = boundary.outer, exclusions: [number, number][][] = []) {
    state.local = true;
    state.datasets = { basemap: true, streetDetail: false };
    await refreshOsmQueryEngineCoverage(console, async () => [
      {
        type: "osm-pbf",
        current: true,
        id: "region",
        sizeBytes: 123,
        path: "/data/region.osm.pbf",
        downloadedAt: "2026-12-01",
        osmBoundary: { outer, exclusions },
      },
    ]);
  }
  it("keeps worldwide tiles local through regional coverage and outages", async () => {
    vi.stubEnv("TILESERVER_BASEMAP", "openfreemap");
    vi.stubEnv("MAPTILER_API_KEY", "secret");
    state.rows = [...approved, { key: "basemap.hostedFallback", value: true }];
    await localExtract();
    for (const local of [true, false]) {
      state.local = local;
      const config = (await request()).json();
      expect(config).toMatchObject({
        selfHostedTilesUrl: "/tiles/data/world.json",
        selfHostedGlyphsUrl: "/tiles",
        onlineVectors: false,
      });
      expect(config).not.toHaveProperty("fallbackCoverage");
    }
  });
  it("closes fallback on failed or expired discovery and recovers without discarding query coverage", async () => {
    state.rows = [...approved, { key: "basemap.hostedFallback", value: true }];
    await localExtract();
    expect((await request()).json().fallbackCoverage).toEqual([boundary]);
    await refreshOsmQueryEngineCoverage({ warn: vi.fn() }, async () => {
      throw new Error("offline");
    });
    expect(getOsmQueryEngineState().extractCoverage).toEqual([boundary]);
    expect((await request()).json()).not.toHaveProperty("fallbackCoverage");
    const replacement = ring(-5, 8);
    await localExtract([replacement]);
    expect((await request()).json().fallbackCoverage[0].outer).toEqual([replacement]);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + COVERAGE_REFRESH_MS + 1);
    expect((await request()).json()).not.toHaveProperty("fallbackCoverage");
    expect(getOsmQueryEngineState().extractCoverage?.[0]?.outer).toEqual([replacement]);
  });
  it("accepts split dateline coverage but rejects an unsplit outer ring or hole", async () => {
    state.rows = [...approved, { key: "basemap.hostedFallback", value: true }];
    const split = [ring(178, 180), ring(-180, -178)];
    await localExtract(split);
    expect((await request()).json().fallbackCoverage[0].outer).toEqual(split);
    await localExtract([ring(178, -178)]);
    expect((await request()).json()).not.toHaveProperty("fallbackCoverage");
    await localExtract(split, [ring(179, -179)]);
    expect((await request()).json()).not.toHaveProperty("fallbackCoverage");
  });
  it("keeps local tiles private by default and when settings are unavailable", async () => {
    await localExtract();
    const setting = SETTING_DEFS.find((def) => def.key === "basemap.hostedFallback");
    expect(setting?.default).toBe(false);
    expect(setting?.env).toBeFalsy();
    state.rows = [{ key: "basemap.hostedFallback", value: setting?.default }];
    expect((await request()).json()).not.toHaveProperty("fallbackCoverage");
    state.fail = true;
    expect((await request()).json()).not.toHaveProperty("fallbackCoverage");
  });
  it("only publishes the boundary and hosted choice for opted-in managed tiles with known coverage", async () => {
    state.rows = [{ key: "basemap.hostedFallback", value: true }, ...approved];
    state.secrets = { "maptiler.apiKey": "private-key" };
    state.local = true;
    expect((await request()).json()).not.toHaveProperty("fallbackCoverage");
    await localExtract();
    const res = await request();
    expect(mapConfigSchema.parse(res.json())).toMatchObject({
      fallbackCoverage: [boundary],
      hostedBasemapProvider: "openfreemap",
      onlineVectors: true,
      selfHostedTilesUrl: "/tiles/data/openmapx.json",
    });
    expect(res.body).not.toContain("private-key");
    state.datasets = { basemap: false, streetDetail: true };
    expect((await request()).json()).not.toHaveProperty("fallbackCoverage");
  });
  it("returns keyless defaults without secret fields", async () => {
    vi.stubEnv("MAPTILER_API_KEY", "");
    const res = await request();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      hostedBasemapProvider: "auto",
      onlineVectors: false,
      selfHostedTilesUrl: "",
      selfHostedGlyphsUrl: "",
      streetDetailTilesUrl: "",
    });
    expect(res.headers["cache-control"]).toBe("no-store");
  });
  it("separates imagery authorization from vector and terrain access", async () => {
    state.local = true;
    state.secrets = { "maptiler.apiKey": "private-db-key" };
    state.rows = [{ key: "basemap.imagery", value: "maptiler" }];
    expect((await request()).json().imagery).toMatchObject({
      available: false,
      reason: "unqualified",
    });
    state.rows.push(
      { key: "maptiler.satelliteProxyApproved", value: true },
      {
        key: "dataUse.approvedSources",
        value: approvalCode("maptiler-satellite", "private-db-key"),
      },
    );
    const response = await request();
    expect(mapConfigSchema.parse(response.json())).toMatchObject({
      imagery: { available: true, endpoint: "maptiler" },
      terrain: { available: false },
      contours: { available: false },
      onlineVectors: false,
    });
    expect(response.body).not.toContain("private-db-key");
    state.rows.push(...approved, { key: "dataUse.localQueriesOnly", value: true });
    expect((await request()).json()).toMatchObject({
      onlineVectors: false,
      imagery: { available: false, reason: "local-only" },
    });
  });
  it("uses admin selection and key but never exposes the credential", async () => {
    state.rows = approved;
    state.secrets = { "maptiler.apiKey": "private-db-key" };
    const res = await request();
    expect(res.json()).toMatchObject({
      hostedBasemapProvider: "openfreemap",
      onlineVectors: true,
    });
    expect(res.body).not.toContain("private-db-key");
  });
  it("lets the environment selection win over the admin selection", async () => {
    state.rows = approved;
    vi.stubEnv("BASEMAP_PROVIDER", "maptiler");
    expect((await request()).json().onlineVectors).toBe(false);
  });
  it("publishes only public paths for an enabled local tileserver", async () => {
    state.local = true;
    state.fail = true;
    state.datasets = { basemap: true, streetDetail: true };
    const res = await request();
    expect(res.json()).toMatchObject({
      hostedBasemapProvider: "auto",
      onlineVectors: false,
      selfHostedTilesUrl: "/tiles/data/openmapx.json",
      selfHostedGlyphsUrl: "/tiles",
      streetDetailTilesUrl: "/tiles/data/street_detail.json",
    });
    expect(res.body).not.toContain("http://tileserver");
  });
  it("keeps the self-hosted basemap without street detail built before this release", async () => {
    state.local = true;
    state.datasets = { basemap: true, streetDetail: false };
    expect((await request()).json()).toMatchObject({
      selfHostedTilesUrl: "/tiles/data/openmapx.json",
      streetDetailTilesUrl: "",
    });
  });
  it("uses the hosted basemap with local street detail in hosted-basemap mode", async () => {
    vi.stubEnv("MAPTILER_API_KEY", "");
    state.local = true;
    state.datasets = { basemap: false, streetDetail: true };
    state.rows = approved;
    const res = await request();
    expect(res.json()).toMatchObject({
      hostedBasemapProvider: "openfreemap",
      onlineVectors: true,
      selfHostedTilesUrl: "",
      selfHostedGlyphsUrl: "",
      streetDetailTilesUrl: "/tiles/data/street_detail.json",
    });
  });
  it("falls back to the hosted basemap when the tileserver serves neither file", async () => {
    state.local = true;
    state.datasets = { basemap: false, streetDetail: false };
    expect((await request()).json()).toMatchObject({
      selfHostedTilesUrl: "",
      selfHostedGlyphsUrl: "",
      streetDetailTilesUrl: "",
    });
  });
  it("keeps today's answer while the tileserver probe fails", async () => {
    state.local = true;
    state.fail = true;
    state.datasets = null;
    expect((await request()).json()).toMatchObject({
      selfHostedTilesUrl: "/tiles/data/openmapx.json",
      selfHostedGlyphsUrl: "/tiles",
      streetDetailTilesUrl: "",
    });
  });
});
