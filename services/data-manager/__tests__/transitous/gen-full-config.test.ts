import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type TransitousRunnerScript,
  transitousRunnerArgv,
} from "@openmapx/core/transitous-runner";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run as genFullConfigRun } from "../../src/jobs/transitous/gen-full-config.js";
import { resolveOperationsProfile } from "../../src/jobs/transitous/operations-profile.js";
import { buildJobContext } from "../../src/jobs/transitous/pipeline.js";
import { StateStore } from "../../src/state.js";

let tmp: string | undefined;
const ENV_KEYS = [
  "MOTIS_INCREMENTAL_RT_UPDATE",
  "MOTIS_ELEVATORS_URL",
  "MOTIS_ELEVATORS_AUTH",
  "MOTIS_OSR_FOOTPATH",
  "MOTIS_TILES",
  "MOTIS_ROUTE_SHAPES",
  "MOTIS_REGION",
  "OPENMAPX_REGION",
  "OPENMAPX_TRANSITOUS_FEED_PROXY_URL",
] as const;
const originalEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of ENV_KEYS) {
    originalEnv[k] = process.env[k];
    delete process.env[k];
  }
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (originalEnv[k] === undefined) delete process.env[k];
    else process.env[k] = originalEnv[k];
  }
  if (tmp) {
    rmSync(tmp, { recursive: true, force: true });
    tmp = undefined;
  }
});

function setupCatalog(initialConfigYaml: string): {
  dataDir: string;
  catalogDir: string;
  configPath: string;
} {
  tmp = mkdtempSync(join(tmpdir(), "openmapx-gen-full-config-"));
  const catalogDir = join(tmp, ".transitous-catalog");
  const outDir = join(catalogDir, "out");
  mkdirSync(join(catalogDir, "src"), { recursive: true });
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(catalogDir, "src", "generate-motis-config.py"), "");
  const configPath = join(outDir, "config.yml");
  writeFileSync(configPath, initialConfigYaml, "utf-8");
  return { dataDir: tmp, catalogDir, configPath };
}

function ctxFor(
  dataDir: string,
  catalogDir: string,
  countries: string[] = [],
  calls?: TransitousRunnerScript[],
) {
  const ctx = buildJobContext({
    dataDir,
    store: new StateStore(dataDir),
    countries,
    // The catalog fixture supplies config.yml. Simulate an empty proxy feed list.
    runScript: async (run) => {
      calls?.push(run);
      if (run.script === "feed-proxy-vars-to-json") {
        writeFileSync(join(catalogDir, "out", "feed-proxy-vars.json"), "{}");
      }
    },
    now: () => "2026-05-01T00:00:00.000Z",
  });
  ctx.state.catalogDir = catalogDir;
  return ctx;
}

const TEMPLATE = `server:
  port: 8080
osr_footpath: false
elevators: false
timetable:
  update_interval: 60
  incremental_rt_update: false
  datasets:
    foo:
      path: foo.gtfs.zip
`;

const TEMPLATE_WITH_OSM = `server:
  port: 8080
street_routing: true
osm: planet-latest.osm.pbf
timetable:
  datasets:
    foo:
      path: foo.gtfs.zip
`;

const TEMPLATE_WITH_TILES = `server:
  port: 8080
osm: planet-latest.osm.pbf
tiles:
  profile: /opt/motis/tiles-profiles/full.lua
  coastline: land-polygons-complete-4326.zip
timetable:
  datasets:
    foo:
      path: foo.gtfs.zip
`;

describe("gen-full-config osm region override (promote-config parity)", () => {
  it("uses the full refresh download when the region was provided only for this update", async () => {
    const fx = setupCatalog(TEMPLATE_WITH_OSM);
    const ctx = ctxFor(fx.dataDir, fx.catalogDir, ["de"]);
    ctx.refreshStreet = { filename: "europe-germany.osm.pbf", sourceIdentity: "a".repeat(64) };
    const result = await genFullConfigRun(ctx);
    expect(result.status).toBe("succeeded");
    expect(readFileSync(fx.configPath, "utf8")).toMatch(/^osm: europe-germany\.osm\.pbf$/m);
  });

  it("points the staged config's osm at the region pbf", async () => {
    process.env.OPENMAPX_REGION = "europe/germany";
    const fx = setupCatalog(TEMPLATE_WITH_OSM);
    const result = await genFullConfigRun(ctxFor(fx.dataDir, fx.catalogDir, ["de"]));
    expect(result.status).toBe("succeeded");
    expect(result.artifacts).toMatchObject({ osmRegionOverridden: true });
    // This is the regression: the serve config must NOT keep planet-latest, or
    // the post-promote `/motis import` verify-fails on a missing extract.
    expect(readFileSync(fx.configPath, "utf-8")).toMatch(/^osm: europe-germany\.osm\.pbf$/m);
  });

  it("prefers MOTIS_REGION over OPENMAPX_REGION", async () => {
    process.env.OPENMAPX_REGION = "europe/germany";
    process.env.MOTIS_REGION = "europe/france";
    const fx = setupCatalog(TEMPLATE_WITH_OSM);
    const result = await genFullConfigRun(ctxFor(fx.dataDir, fx.catalogDir));
    expect(result.artifacts).toMatchObject({ osmRegionOverridden: true });
    expect(readFileSync(fx.configPath, "utf-8")).toMatch(/^osm: europe-france\.osm\.pbf$/m);
  });

  it("maps the planet region to planet.osm.pbf", async () => {
    process.env.OPENMAPX_REGION = "planet";
    const fx = setupCatalog(TEMPLATE_WITH_OSM);
    await genFullConfigRun(ctxFor(fx.dataDir, fx.catalogDir));
    // The template already says planet-latest; planet → planet.osm.pbf is a change.
    expect(readFileSync(fx.configPath, "utf-8")).toMatch(/^osm: planet\.osm\.pbf$/m);
  });

  it("leaves osm alone when no region is configured", async () => {
    const fx = setupCatalog(TEMPLATE_WITH_OSM);
    const result = await genFullConfigRun(ctxFor(fx.dataDir, fx.catalogDir, ["de"]));
    expect(result.artifacts).toMatchObject({ osmRegionOverridden: false });
    expect(readFileSync(fx.configPath, "utf-8")).toMatch(/^osm: planet-latest\.osm\.pbf$/m);
  });
  it("is a no-op for a transit-only config with no osm key", async () => {
    process.env.OPENMAPX_REGION = "europe/germany";
    const fx = setupCatalog(TEMPLATE); // no `osm:` line
    const result = await genFullConfigRun(ctxFor(fx.dataDir, fx.catalogDir));
    expect(result.status).toBe("succeeded");
    expect(result.artifacts).toMatchObject({ osmRegionOverridden: false });
    expect(readFileSync(fx.configPath, "utf-8")).not.toMatch(/^osm:/m);
  });
});

describe("gen-full-config tiles disable (promote-config parity)", () => {
  it("strips the tiles block by default (stock motis image ships no tiles profile)", async () => {
    const fx = setupCatalog(TEMPLATE_WITH_TILES);
    const result = await genFullConfigRun(ctxFor(fx.dataDir, fx.catalogDir, ["de"]));
    expect(result.status).toBe("succeeded");
    expect(result.artifacts).toMatchObject({ tilesDisabled: true });
    const updated = readFileSync(fx.configPath, "utf-8");
    // The whole block (key + indented children) is gone, neighbours intact.
    expect(updated).not.toMatch(/^tiles:/m);
    expect(updated).not.toMatch(/tiles-profiles/);
    expect(updated).not.toMatch(/land-polygons/);
    expect(updated).toMatch(/^timetable:/m);
    expect(updated).toMatch(/^osm:/m);
  });

  it("keeps the tiles block when MOTIS_TILES=true", async () => {
    process.env.MOTIS_TILES = "true";
    const fx = setupCatalog(TEMPLATE_WITH_TILES);
    const result = await genFullConfigRun(ctxFor(fx.dataDir, fx.catalogDir, ["de"]));
    expect(result.artifacts).toMatchObject({ tilesDisabled: false });
    expect(readFileSync(fx.configPath, "utf-8")).toMatch(/^tiles:/m);
  });
});

describe("gen-full-config region scoping", () => {
  it.each([{ countries: ["de", "ch"] }, { countries: [] }])(
    "generates one import and serving config for $countries",
    async ({ countries }) => {
      const fx = setupCatalog(TEMPLATE_WITH_OSM);
      const calls: TransitousRunnerScript[] = [];
      const result = await genFullConfigRun(ctxFor(fx.dataDir, fx.catalogDir, countries, calls));
      expect(result.status).toBe("succeeded");
      expect(
        calls
          .filter((run) => run.script === "generate-motis-config" && !run.feedProxy)
          .map((run) => transitousRunnerArgv(run)),
      ).toEqual([["./src/generate-motis-config.py", "--skip-missing-files", ...countries]]);
    },
  );
});

describe("gen-full-config realtime independence", () => {
  const TEMPLATE_WITH_RT = `server:
  port: 8080
timetable:
  datasets:
    de-bvg:
      rt:
        - url: https://rt.triptix.tech/feed/de-bvg-0
        - url: https://rt.triptix.tech/feed/de-vbb-0
`;

  // A ctx whose script runner simulates the --feed-proxy run producing
  // feed-proxy vars (the keys = the feeds our proxy serves), so the selective
  // RT rewrite has a feed-id set to act on.
  function ctxWithProxyVars(catalogDir: string, dataDir: string, proxyKeys: string[]) {
    const ctx = buildJobContext({
      dataDir,
      store: new StateStore(dataDir),
      countries: ["de"],
      runScript: async (run) => {
        if (run.script === "feed-proxy-vars-to-json") {
          const vars = Object.fromEntries(
            proxyKeys.map((k) => [k, { url: `https://origin.example/gtfsrt/${k}` }]),
          );
          writeFileSync(join(catalogDir, "out", "feed-proxy-vars.json"), JSON.stringify(vars));
        }
      },
      now: () => "2026-05-01T00:00:00.000Z",
    });
    ctx.state.catalogDir = catalogDir;
    return ctx;
  }

  it("repoints only the feeds our proxy serves onto our feed-proxy (default URL)", async () => {
    const fx = setupCatalog(TEMPLATE_WITH_RT);
    const result = await genFullConfigRun(
      ctxWithProxyVars(fx.catalogDir, fx.dataDir, ["de-bvg-0"]),
    );
    expect(result.status).toBe("succeeded");
    expect(result.artifacts).toMatchObject({ rtRewritten: 1 });
    const updated = readFileSync(fx.configPath, "utf-8");
    // de-bvg-0 is in our proxy set → repointed.
    expect(updated).toContain("http://openmapx-motis-feed-proxy/feed/de-bvg-0");
    // de-vbb-0 is NOT served by our proxy → left on the origin rather than broken.
    expect(updated).toContain("https://rt.triptix.tech/feed/de-vbb-0");
  });

  it("uses an explicit feed-proxy URL override when provided", async () => {
    process.env.OPENMAPX_TRANSITOUS_FEED_PROXY_URL = "http://feed-proxy.example";
    const fx = setupCatalog(TEMPLATE_WITH_RT);
    await genFullConfigRun(ctxWithProxyVars(fx.catalogDir, fx.dataDir, ["de-bvg-0"]));
    expect(readFileSync(fx.configPath, "utf-8")).toContain(
      "http://feed-proxy.example/feed/de-bvg-0",
    );
  });

  it("falls back to the default URL when the env var is set but empty", async () => {
    // Compose injects `${OPENMAPX_TRANSITOUS_FEED_PROXY_URL:-}` as "" when the
    // operator hasn't set it — that empty string must NOT become the rewrite
    // target (which would yield a broken "/feed/de-bvg-0").
    process.env.OPENMAPX_TRANSITOUS_FEED_PROXY_URL = "";
    const fx = setupCatalog(TEMPLATE_WITH_RT);
    await genFullConfigRun(ctxWithProxyVars(fx.catalogDir, fx.dataDir, ["de-bvg-0"]));
    expect(readFileSync(fx.configPath, "utf-8")).toContain(
      "http://openmapx-motis-feed-proxy/feed/de-bvg-0",
    );
  });

  it("rewrites the GBFS scalar and persists normalized proxy vars beside the config", async () => {
    const fx = setupCatalog(
      `${TEMPLATE_WITH_RT}gbfs:\n  proxy: https://rt.triptix.tech\n  feeds:\n    bvg:\n      url: https://rt.triptix.tech/feed/de-bvg-0\n`,
    );
    const result = await genFullConfigRun(
      ctxWithProxyVars(fx.catalogDir, fx.dataDir, ["de-bvg-0", "de-vbb-0"]),
    );
    expect(result.status).toBe("succeeded");
    expect(result.artifacts).toMatchObject({ rtRewritten: 3, gbfsProxyRewritten: 1 });
    const updated = readFileSync(fx.configPath, "utf-8");
    expect(updated).toContain("  proxy: http://openmapx-motis-feed-proxy");
    expect(updated).not.toContain("https://rt.triptix.tech");
    expect(
      JSON.parse(
        readFileSync(
          join(fx.catalogDir, "out", ".openmapx-feed-proxy", "feed-proxy-vars.json"),
          "utf-8",
        ),
      ),
    ).toHaveProperty("de-bvg-0");
    expect(
      readFileSync(
        join(fx.catalogDir, "out", ".openmapx-feed-proxy", "conf", "default.conf"),
        "utf-8",
      ),
    ).toContain('location "/feed/de-bvg-0"');
    expect(existsSync(join(fx.dataDir, "motis-feed-proxy"))).toBe(false);
  });

  it("fails instead of promoting GBFS entries absent from the local proxy", async () => {
    const fx = setupCatalog(
      `gbfs:\n  proxy: https://rt.triptix.tech\n  feeds:\n    missing:\n      url: https://rt.triptix.tech/feed/de-missing-0\n`,
    );
    const result = await genFullConfigRun(ctxWithProxyVars(fx.catalogDir, fx.dataDir, []));
    expect(result.status).toBe("failed");
    expect(result.message).toContain("de-missing-0");
  });

  it("fails closed when a sovereign config retains a hosted realtime URL", async () => {
    const fx = setupCatalog(TEMPLATE_WITH_RT);
    const ctx = ctxWithProxyVars(fx.catalogDir, fx.dataDir, ["de-bvg-0"]);
    ctx.operationsPolicy = resolveOperationsProfile({
      profile: "regional-sovereign",
      countries: ["de"],
      source: "build",
      osmInput: "germany.osm.pbf",
    });
    const result = await genFullConfigRun(ctx);
    expect(result.status).toBe("failed");
    expect(result.message).toMatch(/sovereign.*prohibited hosted runtime URLs/);
    expect(result.message).toContain("rt.triptix.tech/feed/de-vbb-0");
  });
});

describe("gen-full-config incremental_rt_update override", () => {
  it("flips the flag to true when MOTIS_INCREMENTAL_RT_UPDATE=true", async () => {
    process.env.MOTIS_INCREMENTAL_RT_UPDATE = "true";
    const fx = setupCatalog(TEMPLATE);
    const result = await genFullConfigRun(ctxFor(fx.dataDir, fx.catalogDir));
    expect(result.status).toBe("succeeded");
    expect(result.artifacts).toMatchObject({ incrementalRtOverridden: true });
    const updated = readFileSync(fx.configPath, "utf-8");
    expect(updated).toMatch(/incremental_rt_update:\s*true/);
  });

  it("leaves the flag alone when the env var is unset", async () => {
    delete process.env.MOTIS_INCREMENTAL_RT_UPDATE;
    const fx = setupCatalog(TEMPLATE);
    const result = await genFullConfigRun(ctxFor(fx.dataDir, fx.catalogDir));
    expect(result.status).toBe("succeeded");
    expect(result.artifacts).toMatchObject({ incrementalRtOverridden: false });
    expect(readFileSync(fx.configPath, "utf-8")).toMatch(/incremental_rt_update:\s*false/);
  });

  it("is a no-op when the desired value already matches", async () => {
    process.env.MOTIS_INCREMENTAL_RT_UPDATE = "false";
    const fx = setupCatalog(TEMPLATE);
    const result = await genFullConfigRun(ctxFor(fx.dataDir, fx.catalogDir));
    expect(result.artifacts).toMatchObject({ incrementalRtOverridden: false });
  });

  it("accepts truthy aliases (1, yes, on)", async () => {
    for (const value of ["1", "yes", "on"]) {
      process.env.MOTIS_INCREMENTAL_RT_UPDATE = value;
      const fx = setupCatalog(TEMPLATE);
      const result = await genFullConfigRun(ctxFor(fx.dataDir, fx.catalogDir));
      expect(result.artifacts).toMatchObject({ incrementalRtOverridden: true });
      rmSync(fx.dataDir, { recursive: true, force: true });
      tmp = undefined;
    }
  });

  it("ignores unparseable env values without throwing", async () => {
    process.env.MOTIS_INCREMENTAL_RT_UPDATE = "maybe";
    const fx = setupCatalog(TEMPLATE);
    const result = await genFullConfigRun(ctxFor(fx.dataDir, fx.catalogDir));
    expect(result.status).toBe("succeeded");
    expect(result.artifacts).toMatchObject({ incrementalRtOverridden: false });
  });
});

describe("gen-full-config elevators override", () => {
  it("injects an elevators block (with auth header) when MOTIS_ELEVATORS_URL is set", async () => {
    process.env.MOTIS_ELEVATORS_URL = "https://fasta.example/api";
    process.env.MOTIS_ELEVATORS_AUTH = "Bearer secret";
    const fx = setupCatalog(TEMPLATE);
    const result = await genFullConfigRun(ctxFor(fx.dataDir, fx.catalogDir));
    expect(result.status).toBe("succeeded");
    expect(result.artifacts).toMatchObject({ elevatorsOverridden: true });
    const updated = readFileSync(fx.configPath, "utf-8");
    expect(updated).toMatch(/elevators:\n {2}url: https:\/\/fasta\.example\/api/);
    expect(updated).toMatch(/headers:\n {4}Authorization: Bearer secret/);
    // Other top-level keys remain intact.
    expect(updated).toMatch(/^timetable:/m);
  });

  it("leaves elevators disabled when the env var is unset", async () => {
    const fx = setupCatalog(TEMPLATE);
    const result = await genFullConfigRun(ctxFor(fx.dataDir, fx.catalogDir));
    expect(result.artifacts).toMatchObject({ elevatorsOverridden: false });
    expect(readFileSync(fx.configPath, "utf-8")).toMatch(/elevators:\s*false/);
  });
});

describe("gen-full-config osr_footpath override", () => {
  it("flips osr_footpath to true when MOTIS_OSR_FOOTPATH=true", async () => {
    process.env.MOTIS_OSR_FOOTPATH = "true";
    const fx = setupCatalog(TEMPLATE);
    const result = await genFullConfigRun(ctxFor(fx.dataDir, fx.catalogDir));
    expect(result.artifacts).toMatchObject({ osrFootpathOverridden: true });
    expect(readFileSync(fx.configPath, "utf-8")).toMatch(/osr_footpath:\s*true/);
  });

  it("leaves osr_footpath alone when the env var is unset", async () => {
    const fx = setupCatalog(TEMPLATE);
    const result = await genFullConfigRun(ctxFor(fx.dataDir, fx.catalogDir));
    expect(result.artifacts).toMatchObject({ osrFootpathOverridden: false });
    expect(readFileSync(fx.configPath, "utf-8")).toMatch(/osr_footpath:\s*false/);
  });
});

const TEMPLATE_WITH_SHAPES = `server:
  port: 8080
street_routing: true
osm: planet-latest.osm.pbf
timetable:
  with_shapes: true
  datasets:
    foo:
      path: foo.gtfs.zip
`;

describe("gen-full-config route_shapes override", () => {
  it("injects a route_shapes block nested in timetable when MOTIS_ROUTE_SHAPES=missing", async () => {
    process.env.MOTIS_ROUTE_SHAPES = "missing";
    const fx = setupCatalog(TEMPLATE_WITH_SHAPES);
    const result = await genFullConfigRun(ctxFor(fx.dataDir, fx.catalogDir));
    expect(result.artifacts).toMatchObject({ routeShapesOverridden: true });
    const written = readFileSync(fx.configPath, "utf-8");
    // Nested one level under timetable (2-space indent), directly after
    // with_shapes: mode, a rail-scoped clasz block, then the max_stops safeguard.
    expect(written).toMatch(
      /^ {2}with_shapes: true\n {2}route_shapes:\n {4}mode: missing\n {4}clasz:\n {6}BUS: false\n {6}COACH: false\n {4}max_stops: 300$/m,
    );
  });

  it("maps MOTIS_ROUTE_SHAPES=all to mode: all", async () => {
    process.env.MOTIS_ROUTE_SHAPES = "all";
    const fx = setupCatalog(TEMPLATE_WITH_SHAPES);
    await genFullConfigRun(ctxFor(fx.dataDir, fx.catalogDir));
    expect(readFileSync(fx.configPath, "utf-8")).toMatch(/route_shapes:\n {4}mode: all/);
  });

  it("leaves the config untouched when MOTIS_ROUTE_SHAPES is unset", async () => {
    const fx = setupCatalog(TEMPLATE_WITH_SHAPES);
    const result = await genFullConfigRun(ctxFor(fx.dataDir, fx.catalogDir));
    expect(result.artifacts).toMatchObject({ routeShapesOverridden: false });
    expect(readFileSync(fx.configPath, "utf-8")).not.toContain("route_shapes:");
  });

  it("does not inject when with_shapes is absent", async () => {
    process.env.MOTIS_ROUTE_SHAPES = "missing";
    const fx = setupCatalog(TEMPLATE_WITH_OSM);
    const result = await genFullConfigRun(ctxFor(fx.dataDir, fx.catalogDir));
    expect(result.artifacts).toMatchObject({ routeShapesOverridden: false });
    expect(readFileSync(fx.configPath, "utf-8")).not.toContain("route_shapes:");
  });
});
