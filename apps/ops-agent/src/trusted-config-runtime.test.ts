import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { provisionControlDirectories } from "@openmapx/core/build-artifacts";
import { opsOperationFingerprint } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { afterEach, describe, expect, it } from "vitest";
import { testExecution } from "./__fixtures__/execution";
import { createUnavailableRuntime, dispatchOpsOperation } from "./runtime";
import { installTrustedConfigurationRuntime } from "./trusted-config-runtime";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function service(id: string): services.LoadedService {
  return {
    manifest: {
      id,
      name: id,
      version: "1.0.0",
      quality: "built-in",
      container: {
        image: `example/${id}`,
        tag: "1",
        ...(id === "api" ? { environment: { DOCKER_CONFIG: "/root/.docker" } } : {}),
      },
      configSchema: {
        type: "object",
        properties: {
          PUBLIC_SETTING: { type: "string" },
          PRIVATE_SETTING: { type: "string", "x-openmapx-secret": true },
        },
      },
    },
    directory: `/trusted/services/${id}`,
    isBuiltIn: true,
    enabled: true,
  };
}

/** The operator's selection, as `services enable` or the admin panel leaves it. */
function select(infraDir: string, roots: string[]): void {
  const path = services.serviceSelectionPath(infraDir);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify({ selected: roots }), { mode: 0o600 });
}

const deploymentUserEnv = `UID=${process.geteuid?.() ?? 0}\nGID=${process.getegid?.() ?? 0}\n`;

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "openmapx-trusted-runtime-"));
  roots.push(root);
  const infraDir = join(root, "infra", "docker");
  mkdirSync(infraDir, { recursive: true, mode: 0o700 });
  // The whole checkout at the agent's path, as earlier releases mounted it.
  mkdirSync(join(root, "services"), { mode: 0o755, recursive: true });
  // The deployment's user, which only a host render writes into .env.
  writeFileSync(join(infraDir, ".env"), deploymentUserEnv, { mode: 0o600 });
  select(infraDir, ["alpha"]);
  const current = join(infraDir, services.CURRENT_CONFIGURATION);
  return {
    root,
    infraDir,
    current,
    generations: join(infraDir, services.CONFIGURATION_GENERATIONS),
    compose: join(current, "docker-compose.generated.yml"),
    selection: join(current, "service-selection.json"),
    hardlinks: join(current, "docker-compose.generated.hardlinks.json"),
  };
}

/** Point the current pointer at a generation, with the link text the writer uses. */
describe("ops-agent trusted configuration runtime", () => {
  it("inspects the sources of a service with 512 configuration fields and refuses 513 by name", async () => {
    const paths = fixture();
    mkdirSync(join(paths.infraDir, "data"), { recursive: true, mode: 0o700 });
    await provisionControlDirectories(paths.infraDir);
    const ingest = (settings: number): services.LoadedService => {
      const community = service("openconditions-ingest");
      community.isBuiltIn = false;
      community.extension = { id: "openconditions", approvedGrants: [] };
      community.manifest.quality = "community";
      community.manifest.configSchema = {
        type: "object",
        properties: Object.fromEntries(
          Array.from({ length: settings }, (_, index) => [
            `OPENCONDITIONS_FEED_SETTING_${index}`,
            { type: "string" },
          ]),
        ),
      };
      return community;
    };
    const inspect = async (settings: number) => {
      const runtime = createUnavailableRuntime();
      const registered = [service("alpha"), ingest(settings)];
      installTrustedConfigurationRuntime(runtime, {
        services: registered,
        loadAuthority: async () => ({
          revisionId: `authority-${settings}`,
          services: registered,
          integrationSchemas: new Map(),
        }),
        infraDir: paths.infraDir,
      });
      const operation = { kind: "configuration.sources.inspect" } as const;
      return dispatchOpsOperation(runtime, operation, {
        execution: testExecution(),
        signal: new AbortController().signal,
        emitLog() {},
        claim: {
          operation,
          fingerprint: opsOperationFingerprint(operation),
          source: "registry",
          capability: { revisionId: "registry-v1", values: {} },
        },
      });
    };
    const observed = await inspect(510);
    expect(
      observed.services.find((entry) => entry.serviceId === "openconditions-ingest")?.fields,
    ).toHaveLength(512);
    await expect(inspect(511)).rejects.toThrow(
      'Service "openconditions-ingest" has 513 configuration fields; a service may have at most 512',
    );
  });
});
