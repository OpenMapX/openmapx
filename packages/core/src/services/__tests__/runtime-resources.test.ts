import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { renderServiceSnippet } from "../compose-renderer";
import { resolveServiceConfigFromEnv } from "../config-resolver";
import {
  assertTrustedConfigurationSchema,
  validateTrustedConfigurationValues,
} from "../configuration-schema";
import type { LoadedService, ServiceManifest } from "../types";

const servicesDir = resolve(import.meta.dirname, "../../../../../services");
const expectedIds =
  "api brouter data-manager dawarich-app dawarich-postgis dawarich-redis dawarich-sidekiq elasticsearch geors local-ai martin motis motis-feed-proxy motis-staging nominatim osrm otp overpass pelias pelias-pip pelias-placeholder photon postgis redis regol-server tachyon tileserver traefik transitous-runner valhalla web well-known"
    .split(" ")
    .sort();
function manifest(id: string): ServiceManifest {
  return JSON.parse(readFileSync(resolve(servicesDir, id, "service.json"), "utf8"));
}
function render(id: string, values: Record<string, unknown>, isBuiltIn = true) {
  const service: LoadedService = {
    manifest: manifest(id),
    directory: resolve(servicesDir, id),
    isBuiltIn,
    enabled: true,
  };
  return renderServiceSnippet(service, {
    existsSync: () => true,
    resolvedServiceConfigs: new Map([[id, values]]),
  });
}
describe("operator runtime resources", () => {
  it("leaves Valhalla unset unless the operator supplies a URL", () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: Compose environment substitution
    expect(render("api", {}).environment).toHaveProperty("VALHALLA_URL", "${VALHALLA_URL:-}");
  });
  it("covers the exact built-in inventory with bounded optional resource fields", () => {
    expect(
      readdirSync(servicesDir)
        .filter((id) => {
          try {
            manifest(id);
            return true;
          } catch {
            return false;
          }
        })
        .sort(),
    ).toEqual(expectedIds);
    for (const id of expectedIds) {
      expect(() => assertTrustedConfigurationSchema(manifest(id).configSchema), id).not.toThrow();
      const props = manifest(id).configSchema?.properties as Record<string, unknown>;
      expect(props?.OPENMAPX_MEMORY_MIB, id).toMatchObject({
        type: "integer",
        minimum: 16,
        maximum: 1048576,
      });
      expect(props?.OPENMAPX_CPU_LIMIT, id).toMatchObject({
        type: "number",
        minimum: 0.125,
        maximum: 256,
      });
    }
    expect(manifest("valhalla").configSchema?.properties).toHaveProperty("BUILD_ELEVATION");
    expect(manifest("dawarich-app").configSchema?.properties).toHaveProperty("DATABASE_PASSWORD");
  });
  it("renders resource limits instead of environment, preserving unoverridden defaults and GPU", () => {
    expect(
      render("local-ai", { OPENMAPX_MEMORY_MIB: 4096, OPENMAPX_CPU_LIMIT: 1.5 }).deploy?.resources,
    ).toMatchObject({ limits: { memory: "4096m", cpus: "1.5" } });
    expect(render("local-ai", {}).deploy?.resources?.limits?.memory).toBe("${LOCAL_AI_MEMORY:-8g}");
    expect(render("local-ai", { OPENMAPX_MEMORY_MIB: 4096 }).environment).not.toHaveProperty(
      "OPENMAPX_MEMORY_MIB",
    );
    expect(render("redis", {}).environment).toEqual(manifest("redis").container.environment);
  });
  it.each([0, 15, 1048577, 16.5, "32", NaN, Infinity])(
    "refuses invalid memory %s at the render boundary",
    (value) => {
      expect(() => render("redis", { OPENMAPX_MEMORY_MIB: value })).toThrow();
    },
  );
  it.each([0, 0.124, 257, "2", NaN])("refuses invalid CPU %s", (value) => {
    expect(() => render("redis", { OPENMAPX_CPU_LIMIT: value })).toThrow();
  });
  it("refuses community resource escalation regardless of its claimed built-in id", () => {
    expect(() => render("redis", { OPENMAPX_MEMORY_MIB: 4096 }, false)).toThrow();
  });
  it.each([
    { config: {}, memory: 16384, cpu: 4 },
    { config: { OPENMAPX_MEMORY_MIB: 32768, OPENMAPX_CPU_LIMIT: 8 }, memory: 32768, cpu: 8 },
    { config: { OPENMAPX_CPU_LIMIT: 2.5 }, memory: 16384, cpu: 2.5 },
  ])(
    "coordinates both MOTIS slots and preflight at $memory MiB and $cpu CPUs",
    ({ config, memory, cpu }) => {
      const allServices = expectedIds.map((id) => ({
        manifest: manifest(id),
        directory: resolve(servicesDir, id),
        isBuiltIn: true,
        enabled: true,
      }));
      const snippet = (id: string) =>
        renderServiceSnippet(
          { manifest: manifest(id), directory: "/fake", isBuiltIn: true, enabled: true },
          {
            existsSync: () => true,
            allServices,
            resolvedServiceConfigs: new Map([["motis", config]]),
          },
        );
      for (const id of ["motis", "motis-staging"]) {
        const slot = snippet(id);
        expect(slot.deploy?.resources?.limits).toEqual({ memory: `${memory}m`, cpus: String(cpu) });
        expect(slot.ulimits?.nofile).toEqual({ soft: 65536, hard: 65536 });
      }
      const dm = snippet("data-manager");
      expect(dm.environment).toMatchObject({
        MOTIS_SLOT_MEMORY_GB: String(memory / 1024),
        MOTIS_SLOT_CPU: String(cpu),
        MOTIS_FILE_DESCRIPTOR_LIMIT: "65536",
      });
      expect(dm.environment).not.toHaveProperty("MOTIS_BUILD_TIMEOUT_HOURS");
    },
  );
  it("rejects separate staging resource overrides", () => {
    expect(() => render("motis-staging", { OPENMAPX_MEMORY_MIB: 4096 })).toThrow(/primary/);
  });
  it("synthesizes only finite Elasticsearch heap flags and capitalizes Valhalla booleans", () => {
    expect(
      render("elasticsearch", { OPENMAPX_JAVA_HEAP_MIB: 1024 }).environment?.ES_JAVA_OPTS,
    ).toBe("-Xms1024m -Xmx1024m");
    expect(
      render("elasticsearch", { OPENMAPX_JAVA_HEAP_MIB: 1024 }).environment,
    ).not.toHaveProperty("OPENMAPX_JAVA_HEAP_MIB");
    expect(
      render("valhalla", { SERVE_TILES: false, BUILD_ELEVATION: true }).environment,
    ).toMatchObject({ SERVE_TILES: "False", BUILD_ELEVATION: "True" });
    expect(() =>
      render("elasticsearch", { OPENMAPX_JAVA_HEAP_MIB: "1024 -javaagent:x" }),
    ).toThrow();
  });
  it("does not interpret a community manifest's environment as host-variable authority", () => {
    const untrusted = {
      id: "community-example",
      quality: "built-in",
      firstParty: true,
      configSchema: {
        type: "object",
        properties: { PUBLIC_VALUE: { type: "string", default: "safe-default" } },
      },
      container: { environment: { PUBLIC_VALUE: "${DATABASE_URL}" } },
    };
    const resolved = resolveServiceConfigFromEnv(untrusted, {
      DATABASE_URL: "synthetic-platform-secret",
    });
    expect(JSON.stringify(resolved)).not.toContain("synthetic-platform-secret");
  });
  it("owns host-backed resource expressions and parses SERVICE numeric intent strictly", () => {
    expect(
      resolveServiceConfigFromEnv(
        manifest("local-ai"),
        { LOCAL_AI_MEMORY: "16g" },
        { firstParty: true },
      ).OPENMAPX_MEMORY_MIB,
    ).toMatchObject({ source: "env" });
    expect(
      resolveServiceConfigFromEnv(manifest("redis"), { SERVICE_REDIS_OPENMAPX_MEMORY_MIB: "4096" })
        .OPENMAPX_MEMORY_MIB,
    ).toMatchObject({ source: "env", value: 4096 });
    expect(() =>
      resolveServiceConfigFromEnv(manifest("redis"), {
        SERVICE_REDIS_OPENMAPX_MEMORY_MIB: "garbage",
      }),
    ).toThrow();
  });
  it("validates supported settings and URL forms with the same trusted snapshot grammar", () => {
    const schema = manifest("web").configSchema;
    expect(
      validateTrustedConfigurationValues(
        {
          NEXT_PUBLIC_TERRAIN_DEM_TILEJSON_URL: "/local-dem/tiles.json",
          NEXT_PUBLIC_TRAFFIC_TILE_URL_TEMPLATE: "/traffic/{z}/{x}/{y}.png",
          NEXT_PUBLIC_TRAFFIC_MIN_ZOOM: 8,
        },
        schema,
      ),
    ).toBe(true);
    for (const value of [
      "//evil.test/x",
      "https://u:p@evil.test/x",
      "/x\\y",
      "/x/{unsupported}",
      "/x\n",
    ])
      expect(
        validateTrustedConfigurationValues(
          { NEXT_PUBLIC_TRAFFIC_TILE_URL_TEMPLATE: value },
          schema,
        ),
        value,
      ).toBe(false);
    expect(validateTrustedConfigurationValues({ NEXT_PUBLIC_TILES_URL: "/x/{z}" }, schema)).toBe(
      false,
    );
    expect(validateTrustedConfigurationValues({ NEXT_PUBLIC_TRAFFIC_MIN_ZOOM: 25 }, schema)).toBe(
      false,
    );
  });
});

it("shares only immutable regol inputs with geors and keeps writable storage separate", () => {
  const service = render("geors", {});
  expect(service.depends_on).toHaveProperty("regol-server");
  expect(service.volumes).toEqual([
    ...["start.sh", "Cargo.toml", "Cargo.lock", "src"].map((name) =>
      expect.stringContaining(`engine/${name}:/engine/${name}:ro`),
    ),
    "./data/.inputs/regol-server/osm-pbf:/osm:ro",
    "./data/regol-server:/regol:ro",
    "./data/geors/state:/data",
  ]);
});
