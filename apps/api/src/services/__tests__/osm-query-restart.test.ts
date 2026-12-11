import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { services } from "@openmapx/core/server";
import { setOsmQueryEngineState } from "@openmapx/core/utils/platform-endpoints";
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  setOsmQueryEngineState(null);
});

async function restart(infraDir?: string) {
  const fixture = join(import.meta.dirname, "fixtures/osm-query-restart.mjs");
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      "--import",
      createRequire(import.meta.url).resolve("tsx/esm"),
      fixture,
      ...(infraDir ? [infraDir] : []),
    ],
    {
      env: {
        ...process.env,
        OPS_AGENT_URL: "http://openmapx-ops-agent:4300",
        OPS_AGENT_TOKEN_FILE: "/unused",
        OSM_QUERY_PRIMARY_ENGINE: "auto",
        OSM_QUERY_PUBLIC_FALLBACK: "false",
      },
    },
  );
  return JSON.parse(stdout);
}

it.each([true, false])(
  "restores committed Overpass enabled=%s in a new API process with stale container env",
  async (enable) => {
    vi.stubEnv("OPENMAPX_APPLIED_SERVICES", enable ? "api" : "api,overpass");
    vi.stubEnv("OPENMAPX_OSM_QUERY_ENGINES", enable ? "" : "overpass:80");
    vi.stubEnv("OVERPASS_URL", enable ? "https://overpass-api.de" : "http://openmapx-overpass:80");
    vi.stubEnv("OPS_AGENT_URL", "");
    vi.resetModules();
    const { getServiceRegistry, initServiceRegistry } = await import("../service-registry");
    await initServiceRegistry();
    const registry = getServiceRegistry();
    expect(registry.get("overpass")?.enabled).toBe(!enable);
    const root = mkdtempSync(join(tmpdir(), "osm-query-restart-"));
    const infraDir = join(root, "infra", "docker");
    try {
      const generation = await services.commitConfigurationGeneration({
        infraDir,
        services: ["api", "overpass", "community"].map((id) => ({
          manifest: {
            id,
            name: id,
            version: "1.0.0",
            quality: "built-in",
            provides: id === "api" ? [] : ["osm-query"],
            container: { image: "example/test", tag: "1", expose: [80] },
          },
          directory: join(root, "services", id),
          isBuiltIn: true,
          enabled: false,
        })),
        input: {
          domain: "maps.example.test",
          selectedRoots: enable ? ["api", "overpass", "community"] : ["api"],
          serviceConfigs: [],
          serviceSecrets: [],
          integrationConfigs: [],
        },
      });
      registry.applyEnabledIds(new Set(generation.enabledServiceIds));
      expect(registry.get("overpass")?.enabled).toBe(enable);
      const boot = await restart(infraDir);
      expect(boot.enabled).toBe(enable);
      expect(boot.endpoint).toEqual(
        enable
          ? { url: "http://openmapx-overpass:80", source: "service" }
          : { url: "https://overpass-api.de", source: "default" },
      );
      expect(boot.engines.map((engine: { serviceId: string }) => engine.serviceId)).toEqual(
        enable ? ["overpass", "community"] : [],
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  30000,
);

it("keeps a known seed when inspection fails even with an incomplete baked ID list", async () => {
  vi.stubEnv("OPENMAPX_APPLIED_SERVICES", "api");
  vi.stubEnv("OPENMAPX_OSM_QUERY_ENGINES", "overpass:80");
  expect((await restart()).endpoint).toEqual({
    url: "http://openmapx-overpass:80",
    source: "service",
  });
}, 30000);
