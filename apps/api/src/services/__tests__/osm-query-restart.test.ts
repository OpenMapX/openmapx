import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { findRepoRoot, services } from "@openmapx/core/server";
import { expect, it } from "vitest";

const overpass = "http://openmapx-overpass:80";
async function restart(applied: string, seed: string, infraDir?: string) {
  const fixture = join(import.meta.dirname, "fixtures/osm-query-restart.mjs");
  const loader = createRequire(import.meta.url).resolve("tsx/esm");
  const args = ["--import", loader, fixture];

  const { stdout } = await promisify(execFile)(process.execPath, args, {
    env: {
      ...process.env,
      ...(infraDir ? { OPENMAPX_ROOT_DIR: join(infraDir, "..", "..") } : {}),
      OPENMAPX_APPLIED_SERVICES: applied,
      OPENMAPX_OSM_QUERY_ENGINES: seed,
      OVERPASS_URL: seed ? overpass : "https://overpass-api.de",
      OPS_AGENT_URL: "http://openmapx-ops-agent:4300",
      OPS_AGENT_TOKEN_FILE: "/unused",
      OSM_QUERY_PRIMARY_ENGINE: "auto",
      OSM_QUERY_ALLOW_PUBLIC_OVERPASS: "false",
    },
  });
  return JSON.parse(stdout);
}

it.each([true, false])(
  "restores committed Overpass enabled=%s in a new API process with stale container env",
  async (enable) => {
    const root = mkdtempSync(join(tmpdir(), "osm-query-restart-"));
    const infraDir = join(root, "infra", "docker");
    try {
      symlinkSync(join(findRepoRoot(), "services"), join(root, "services"));
      await services.commitConfigurationGeneration({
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
        },
      });
      const boot = await restart(
        enable ? "api" : "api,overpass",
        enable ? "" : "overpass:80",
        infraDir,
      );
      expect(boot.enabled).toBe(enable);
      expect(boot.endpoint?.url ?? null).toBe(enable ? overpass : null);
      expect(boot.engines.map((engine: { url: string }) => engine.url)).toEqual(
        enable ? [overpass, "http://openmapx-community:80"] : [],
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  30000,
);

it("keeps a known seed when inspection fails even with an incomplete baked ID list", async () => {
  const boot = await restart("api", "overpass:80");
  expect(boot.endpoint).toEqual({ url: overpass, source: "service" });
}, 30000);
