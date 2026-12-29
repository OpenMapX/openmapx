import type { LoadedIntegration } from "@openmapx/integration-framework";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";

const runtime = vi.hoisted(() => ({
  integrations: [] as LoadedIntegration[],
  healthy: true,
  unprobedChecks: false,
}));
vi.mock("../../integration-host.js", () => ({
  getAllIntegrations: () => runtime.integrations,
  getProviderOrder: () =>
    runtime.integrations.find((item) => item.id === "routing")?.config?.providerOrder ?? [],
  getIntegration: (id: string) => runtime.integrations.find((item) => item.id === id),
}));
vi.mock("../../services/integration-health.js", () => ({
  isIntegrationHealthy: () => runtime.healthy,
  hasUnprobedChecks: () => runtime.unprobedChecks,
}));

const { buildTestApp } = await import("../../test/app.js");
const { capabilitiesRoute } = await import("../capabilities.js");
const { resetOsmConfigForTests } = await import("../../utils/osm-config.js");

let app: FastifyInstance;

async function capabilities(env: Record<string, string | undefined>) {
  const previous: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetOsmConfigForTests();
  app = await buildTestApp(capabilitiesRoute, { prefix: "/api" });
  const response = await app.inject({ method: "GET", url: "/api/capabilities" });
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetOsmConfigForTests();
  return response;
}

afterEach(async () => {
  await app?.close();
  runtime.integrations = [];
  runtime.healthy = true;
  runtime.unprobedChecks = false;
});

describe("GET /api/capabilities", () => {
  it("serializes every loaded service's complete public contract, including disabled services", async () => {
    const row: LoadedIntegration = {
      id: "fixture",
      manifest: {
        id: "fixture",
        domains: ["transit"],
        healthCheck: { type: "http", url: "https://private.test" },
      },
      enabled: true,
      isBuiltIn: true,
      strings: {},
      config: { apiKey: "private-secret" },
      directory: "private-directory",
      providers: new Map(),
      loadState: "loaded",
      shutdownHandlers: [],
    };
    runtime.integrations = [row, { ...row, id: "disabled", enabled: false }];
    runtime.healthy = false;
    const response = await capabilities({});
    expect(response.json().services).toEqual({
      fixture: { enabled: true, healthy: false, available: false, domains: ["transit"] },
      disabled: { enabled: false, healthy: false, available: false, domains: ["transit"] },
    });
    expect(response.body).not.toContain("private-");
    expect(response.body).not.toContain("configured");

    // Its hosted sources, which are not probed, may work without the local one that is down.
    await app.close();
    runtime.unprobedChecks = true;
    expect((await capabilities({})).json().services).toMatchObject({
      fixture: { healthy: false, available: true },
      disabled: { healthy: false, available: false },
    });
  });
  it("describes each routing engine by what it can serve, not by its id", async () => {
    const base: LoadedIntegration = {
      id: "routing-acme",
      manifest: { id: "routing-acme", domains: ["routing"] },
      enabled: true,
      isBuiltIn: false,
      strings: {},
      config: {},
      directory: "acme",
      providers: new Map([
        [
          "routing",
          [
            {
              id: "acme",
              supportedModes: ["driving", "walking"],
              supportsTrafficProof: true,
              supportsTimeAware: true,
              getRoute: async () => ({ routes: [] }),
            },
          ],
        ],
      ]),
      loadState: "loaded",
      shutdownHandlers: [],
    };
    runtime.integrations = [
      base,
      {
        ...base,
        id: "routing-plain",
        providers: new Map([
          [
            "routing",
            [
              {
                id: "plain-car",
                supportedModes: ["driving"],
                supportsExclusions: true,
                optimizeRoute: async () => ({ routes: [] }),
              },
              { id: "plain-bike", supportedModes: ["cycling", "driving"] },
            ],
          ],
        ]),
      },
      { ...base, id: "routing", providers: new Map() },
    ];
    const services = (await capabilities({})).json().services;
    expect(services["routing-acme"]).toEqual({
      enabled: true,
      healthy: true,
      available: true,
      domains: ["routing"],
      provides: ["routing"],
      modes: ["driving", "walking"],
      trafficProof: true,
      timeAware: true,
      exclusions: false,
      optimizationModes: [],
    });
    expect(services["routing-plain"]).toMatchObject({
      modes: ["driving", "cycling"],
      trafficProof: false,
      timeAware: false,
      exclusions: true,
      optimizationModes: ["driving"],
    });
    expect(services.routing).toEqual({
      enabled: true,
      healthy: true,
      available: true,
      domains: ["routing"],
    });
    await app.close();
    runtime.integrations = runtime.integrations.map((integration) =>
      integration.id === "routing"
        ? { ...integration, config: { providerOrder: ["routing-acme"] } }
        : integration,
    );
    expect((await capabilities({})).json().services["routing-plain"].optimizationModes).toEqual([]);
  });

  it("preserves the services map and its cache header", async () => {
    const response = await capabilities({});
    expect(response.statusCode).toBe(200);
    expect(response.json()).toHaveProperty("services");
    expect(response.headers["cache-control"]).toBe("private, no-store");
  });

  it.each([
    ["", "leftover", false],
    ["https://api.stadiamaps.com", "", false],
    ["https://height.example", "", true],
    ["http://api.stadiamaps.com", "synthetic", false],
    ["http://127.0.0.1:8002", "", true],
  ])("exposes only the sampling capability for %s", async (url, key, enabled) => {
    runtime.integrations = [
      {
        id: "routing-valhalla",
        manifest: { id: "routing-valhalla", domains: ["routing"] },
        enabled: true,
        isBuiltIn: true,
        strings: {},
        config: {},
        directory: "routing-valhalla",
        providers: new Map(),
        loadState: "loaded",
        shutdownHandlers: [],
      },
    ];
    const response = await capabilities({
      VALHALLA_HEIGHT_CONTROLLED_ENDPOINT: url,
      VALHALLA_API_KEY: key,
    });
    expect(response.json().features.elevationSampling).toBe(enabled);
    expect(response.body).not.toContain("height.example");
    expect(response.body).not.toContain("leftover");
  });

  it("does not offer remote sampling without the integration that publishes the disclosure", async () => {
    const response = await capabilities({
      VALHALLA_HEIGHT_CONTROLLED_ENDPOINT: "https://height.example",
    });
    expect(response.json().features.elevationSampling).toBe(false);
  });

  it("reports the OSM contribution feature as off by default", async () => {
    const response = await capabilities({
      OSM_CONTRIBUTIONS_ENABLED: undefined,
      OSM_CLIENT_ID: undefined,
      OSM_CLIENT_SECRET: undefined,
    });
    expect(response.json().features.osmContributions).toBe(false);
  });

  it("stays off when the flag is on but OAuth is unconfigured", async () => {
    const response = await capabilities({
      OSM_CONTRIBUTIONS_ENABLED: "true",
      OSM_CLIENT_ID: undefined,
      OSM_CLIENT_SECRET: undefined,
    });
    expect(response.json().features.osmContributions).toBe(false);
  });

  it("turns on only with the master flag and both credentials", async () => {
    const response = await capabilities({
      OSM_CONTRIBUTIONS_ENABLED: "true",
      OSM_CLIENT_ID: "id",
      OSM_CLIENT_SECRET: "secret",
    });
    expect(response.json().features.osmContributions).toBe(true);
  });

  it("lists only the sign-in providers with both credentials", async () => {
    const response = await capabilities({
      OSM_CLIENT_ID: "id",
      OSM_CLIENT_SECRET: "secret",
      MAPILLARY_CLIENT_ID: "id",
      MAPILLARY_CLIENT_SECRET: " ",
    });
    expect(response.json().features.signInProviders).toEqual(["openstreetmap"]);
  });

  it("never exposes the direct-write kill switch or any account state", async () => {
    const response = await capabilities({
      OSM_CONTRIBUTIONS_ENABLED: "true",
      OSM_DIRECT_EDITING_ENABLED: "true",
      OSM_CLIENT_ID: "id",
      OSM_CLIENT_SECRET: "secret",
    });
    const body = response.json();
    expect(Object.keys(body.features).sort()).toEqual([
      "elevationSampling",
      "osmContributions",
      "signInProviders",
    ]);
    expect(response.body).not.toContain("directEditing");
    expect(response.body).not.toContain("linked");
    expect(response.body).not.toContain("secret");
  });
});
