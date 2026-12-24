import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import { composePathHost, installedCompose } from "../__fixtures__/compose-path-host";
import { releaseProvenance } from "../__fixtures__/release-provenance";
import { capabilitySecretKey } from "../capability-endpoints";
import { GENERATED_SECRETS_DIRNAME } from "../compose-renderer";
import {
  ConfigurationGenerationConflictError,
  type ConfigurationInput,
  commitConfigurationGeneration,
  currentConfigurationGeneration,
  environmentDifference,
  GENERATION_CLI_IMAGE_FILE,
  GENERATION_ENV_RECORD_FILE,
  initializeConfigurationGenerations,
  makeGenerationCurrent,
  readAppliedConfiguration,
  readAppliedPlatformConfiguration,
  readAppliedRelease,
  readAppliedServiceIds,
  readGenerationCliImage,
  readGenerationConfiguration,
  readGenerationEnvironmentRecord,
  readGenerationRelease,
  readPreviousReleaseGeneration,
  renderConfiguration,
  withConfigurationGenerationWriter,
} from "../configuration-generation";
import {
  CONFIGURATION_GENERATIONS,
  CURRENT_CONFIGURATION,
  configurationGenerationBasePath,
  GENERATED_COMPOSE_FILE,
  readDesiredSelection,
  readServiceSelectionFile,
  readServiceSelectionView,
  SERVICE_SELECTION_FILE,
  serviceSelectionPath,
  stackComposeArgs,
  writeServiceSelectionFile,
} from "../deployment";
import { hostStatePaths } from "../host-state";
import {
  cacheReleaseManifest,
  readCachedReleaseOciDigest,
  releaseCacheDirectory,
} from "../release-cache";
import {
  canonicalReleaseManifest,
  RELEASE_IMAGE_NAMES,
  type ReleaseManifest,
  releaseManifestDigest,
} from "../release-manifest";
import { releaseUpdateDirectory, writeReleaseRecordAtomically } from "../release-updates";
import { restoreInProgressMessage, writeRestoreInstanceState } from "../restore-instance-state";
import { TRAEFIK_ROUTES_FILE } from "../traefik-files";
import type { LoadedService } from "../types";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function checkout() {
  const root = mkdtempSync(join(tmpdir(), "openmapx-generation-"));
  roots.push(root);
  const infraDir = join(root, "infra", "docker");
  mkdirSync(infraDir, { mode: 0o755, recursive: true });
  return { root, infraDir };
}

function service(id: string): LoadedService {
  return {
    manifest: {
      id,
      name: id,
      version: "1.0.0",
      quality: "built-in",
      container: { image: `example/${id}`, tag: "1" },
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
    enabled: false,
  };
}

const services = [service("alpha"), service("beta")];

function input(overrides: Partial<ConfigurationInput> = {}): ConfigurationInput {
  return {
    domain: "maps.example.test",
    selectedRoots: ["alpha"],
    serviceConfigs: [],
    serviceSecrets: [],
    ...overrides,
  };
}

describe("configuration generations", () => {
  it("refuses to commit a generation during a restore", async () => {
    const { infraDir } = checkout();
    const open = {
      version: 1 as const,
      runId: "r1",
      backup: "b1",
      manifestSha256: "a".repeat(64),
      cliRelease: null,
      startedAt: "2026-12-02T09:00:00.000Z",
      steps: {},
      wrote: [],
      lease: null,
      completedAt: null,
    };
    writeRestoreInstanceState(infraDir, open);
    const options = { infraDir, services, input: input() };
    await expect(commitConfigurationGeneration(options)).rejects.toThrow(
      restoreInProgressMessage("b1"),
    );
    // Nothing was written before the refusal.
    expect(existsSync(join(infraDir, CONFIGURATION_GENERATIONS))).toBe(false);
    expect(currentConfigurationGeneration(infraDir)).toBeNull();
    await expect(
      withConfigurationGenerationWriter(infraDir, (writer) => writer.commit(options)),
    ).rejects.toThrow(restoreInProgressMessage("b1"));
    await expect(
      commitConfigurationGeneration({ ...options, restoreInstanceRunId: "r2" }),
    ).rejects.toThrow(restoreInProgressMessage("b1"));
    await expect(
      commitConfigurationGeneration({ ...options, restoreInstanceRunId: "r1" }),
    ).resolves.toBeDefined();
    writeRestoreInstanceState(infraDir, { ...open, completedAt: "2026-12-02T10:00:00.000Z" });
    await expect(commitConfigurationGeneration(options)).resolves.toBeDefined();
  });

  it("carries saved OSM primary through CLI renders", async () => {
    const { infraDir } = checkout();
    expect(readAppliedServiceIds(infraDir, services)).toBeNull();
    expect(readAppliedConfiguration(infraDir)).toEqual({
      serviceConfigs: [],
      serviceSecrets: [],
    });
    await commitConfigurationGeneration({
      infraDir,
      services,
      input: input({
        osmQueryPrimaryEngine: "overpass",
        osmQueryAllowPublicOverpass: false,
      }),
    });
    await commitConfigurationGeneration({
      infraDir,
      services,
      input: input(readAppliedConfiguration(infraDir)),
    });
    expect(readAppliedConfiguration(infraDir).osmQueryPrimaryEngine).toBe("overpass");
    const saved = input(readAppliedConfiguration(infraDir));
    expect.soft(saved.osmQueryAllowPublicOverpass).toBe(false);
    for (const override of ["regol-server # first choice", '"regol-server" # quoted']) {
      writeFileSync(
        join(infraDir, ".env"),
        `OSM_QUERY_PRIMARY_ENGINE=${override}\nOSM_QUERY_ALLOW_PUBLIC_OVERPASS='true' # public\n`,
        {
          mode: 0o600,
        },
      );
      expect.soft(renderConfiguration({ infraDir, services, input: saved }).context).toMatchObject({
        osmQueryPrimaryEngine: "regol-server",
        osmQueryAllowPublicOverpass: true,
      });
    }
  });

  it("gives each application a fresh identity even when content repeats", async () => {
    const { root, infraDir } = checkout();
    const first = await commitConfigurationGeneration({ infraDir, services, input: input() });
    const again = await commitConfigurationGeneration({ infraDir, services, input: input() });

    expect(first.revisionId).toMatch(/^cfg1_[A-Za-z0-9_-]{43}$/);
    expect(again.revisionId).not.toBe(first.revisionId);
    expect(first.enabledServiceIds).toEqual(["alpha"]);
    expect(readAppliedServiceIds(infraDir, services)).toEqual(new Set(["alpha"]));
    const compose = readFileSync(
      join(infraDir, CURRENT_CONFIGURATION, "docker-compose.generated.yml"),
      "utf8",
    );
    expect(compose).toContain("alpha:");
    // The project is the file's, not its generation directory's.
    expect(compose.startsWith("name: openmapx\n")).toBe(true);
    expect(
      existsSync(join(root, "infra/docker/state/host/traefik/dynamic/generated-routes.yml")),
    ).toBe(true);
    // A checkout without Traefik's directory: no container mounts it, so it isn't created.
    expect(existsSync(join(root, "services/traefik/config/dynamic"))).toBe(false);
    // Installed integrations are no longer kept in the checkout.
    expect(existsSync(join(root, "custom_integrations"))).toBe(false);
  });

  it("creates a private regol index as the deployment user without restricting shared data", async () => {
    const { infraDir } = checkout();
    const regol = service("regol-server");
    regol.manifest.bindMounts = [
      { source: "@infra:data/regol-server", target: "/var/lib/regol", readOnly: false },
    ];
    await commitConfigurationGeneration({
      infraDir,
      services: [regol],
      input: input({ selectedRoots: ["regol-server"] }),
    });
    const index = statSync(join(infraDir, "data", "regol-server"));
    expect(index.uid).toBe(statSync(infraDir).uid);
    expect(index.mode & 0o777).toBe(0o700);
    expect(statSync(join(infraDir, "data")).mode & 0o777).toBe(0o777 & ~process.umask());
  });

  it("creates the update status directory, readable by every user, once a service mounts it", async () => {
    const { infraDir } = checkout();
    const web = service("web");
    web.manifest.bindMounts = [
      { source: "@infra:state/web", target: "/var/lib/openmapx/update-status", readOnly: true },
    ];
    const statusDirectory = join(infraDir, "state", "web");

    await commitConfigurationGeneration({ infraDir, services: [...services, web], input: input() });
    expect(existsSync(statusDirectory)).toBe(false);

    await commitConfigurationGeneration({
      infraDir,
      services: [...services, web],
      input: input({ selectedRoots: ["alpha", "web"] }),
    });
    expect(statSync(statusDirectory).mode & 0o777).toBe(0o755);

    chmodSync(statusDirectory, 0o700);
    await commitConfigurationGeneration({
      infraDir,
      services: [...services, web],
      input: input({ selectedRoots: ["alpha", "web"] }),
    });
    expect(statSync(statusDirectory).mode & 0o777).toBe(0o755);
  });

  it("retains commit evidence even if the owner callback fails while its write is settling", async () => {
    const { infraDir } = checkout();
    const error = await withConfigurationGenerationWriter(infraDir, async (writer) => {
      void writer.commit({
        services,
        input: input(),
        afterCommit: async () => {
          throw new Error("post-pointer fault");
        },
      });
      throw new Error("callback fault");
    }).catch((error) => error);
    expect(error.result).toMatchObject({ outcome: "committed", followUp: "failed" });
    expect(readAppliedServiceIds(infraDir, services)).toEqual(new Set(["alpha"]));
  });
  it("does not activate when cancellation arrives after staging rename", async () => {
    const { infraDir } = checkout();
    const controller = new AbortController();
    const error = await commitConfigurationGeneration({
      infraDir,
      services,
      input: input(),
      signal: controller.signal,
      afterGenerationRename: async () => {
        controller.abort();
      },
    }).catch((error) => error);
    expect(error.result).toMatchObject({ outcome: "not_committed" });
    expect(existsSync(join(infraDir, CURRENT_CONFIGURATION))).toBe(false);
    expect(() => readAppliedServiceIds(infraDir, services)).toThrow(
      /generations but none is current/,
    );
  });

  it("exposes only the matching desired and applied selection across switches and rollback", async () => {
    const { infraDir } = checkout();
    const api = service("api");
    api.manifest.bindMounts = [
      {
        source: "@infra:state/api/selection",
        target: "/app/infra/docker/state/api/selection",
        readOnly: true,
      },
    ];
    const read = () => readServiceSelectionView(infraDir);
    expect(read).toThrow("unavailable");
    const commit = () =>
      commitConfigurationGeneration({
        infraDir,
        services: [...services, api],
        input: input({
          selectedRoots: ["alpha", "api"],
          serviceSecrets: [{ serviceId: "alpha", values: { PRIVATE_SETTING: "synthetic-secret" } }],
        }),
      });
    const first = await commit();
    const current = join(infraDir, CURRENT_CONFIGURATION);
    const compose = parseYaml(readFileSync(join(current, GENERATED_COMPOSE_FILE), "utf8"));
    const mount = join(
      current,
      compose.services.api.volumes.find((v: string) => v.includes("/api/selection:")).split(":")[0],
    );
    expect(
      readFileSync(join(current, GENERATED_SECRETS_DIRNAME, "alpha", "PRIVATE_SETTING"), "utf8"),
    ).toContain("synthetic-secret");
    expect(readdirSync(mount).sort()).toEqual(["applied.json", "desired.json"]);
    for (const name of readdirSync(mount))
      expect(readFileSync(join(mount, name), "utf8")).not.toContain("synthetic-secret");
    expect(read().applied.revisionId).toBe(first.revisionId);
    writeServiceSelectionFile(infraDir, ["beta"]);
    expect(read().desired).toEqual({ source: "file", roots: ["beta"] });
    const file = join(mount, "applied.json");
    const stale = readFileSync(file);
    const second = await commit();
    expect(read().applied.revisionId).toBe(second.revisionId);
    writeFileSync(file, stale);
    expect(read).toThrow("unavailable");
    rmSync(file);
    expect(read).toThrow("unavailable");
    await makeGenerationCurrent(infraDir, first.revisionId);
    expect(read().applied.revisionId).toBe(first.revisionId);
    expect(read().desired.roots).toEqual(["alpha", "api"]);
  });

  it("repairs the selection before rollback if invalidation fails before pointer replacement", async () => {
    const { infraDir } = checkout();
    const commit = (selectedRoots: string[]) =>
      commitConfigurationGeneration({ infraDir, services, input: input({ selectedRoots }) });
    writeServiceSelectionFile(infraDir, ["alpha", "beta"]);
    const first = await commit(["alpha", "beta"]);
    // The data plan is invalidated after applied.json and before the rename.
    const plan = join(infraDir, "state/data-manager/applied/plan.json");
    rmSync(plan);
    mkdirSync(plan);
    await expect(commit(["alpha", "beta"])).rejects.toMatchObject({
      result: { outcome: "not_committed" },
    });
    expect(readServiceSelectionView(infraDir)).toMatchObject({
      applied: { revisionId: first.revisionId, enabledServiceIds: ["alpha", "beta"] },
      desired: { roots: ["alpha", "beta"] },
    });
    // A process death in the same window skips the writer's error handler.
    rmSync(join(infraDir, "state/api/selection/applied.json"));
    await initializeConfigurationGenerations(infraDir);
    const recovered = readServiceSelectionView(infraDir);
    expect(recovered.applied.revisionId).toBe(first.revisionId);
    rmSync(plan, { recursive: true });
    const previous = recovered.desired.roots.filter((id) => id !== "beta");
    writeServiceSelectionFile(infraDir, previous);
    // The failed install has removed beta's repository by the time rollback renders.
    const rollback = await commitConfigurationGeneration({
      infraDir,
      services: [service("alpha")],
      input: input({ selectedRoots: previous }),
    });
    expect(readServiceSelectionView(infraDir)).toMatchObject({
      applied: { revisionId: rollback.revisionId, enabledServiceIds: ["alpha"] },
      desired: { roots: ["alpha"] },
    });
  });

  it("only exposes the applied plan to Data Manager across commits and rollback", async () => {
    const { infraDir } = checkout();
    const manager = service("data-manager");
    manager.manifest.bindMounts = [
      {
        source: "@infra:state/data-manager/applied",
        target: "/var/lib/openmapx/state/data-manager/applied",
        readOnly: true,
      },
    ];
    const saved = input({
      selectedRoots: ["alpha", "data-manager"],
      serviceSecrets: [{ serviceId: "alpha", values: { PRIVATE_SETTING: "synthetic-secret" } }],
      platform: { version: 1, defaultRegion: { source: "database", value: "europe/monaco" } },
    });
    const commit = () =>
      commitConfigurationGeneration({ infraDir, services: [...services, manager], input: saved });
    const first = await commit();
    const current = join(infraDir, CURRENT_CONFIGURATION);
    const compose = parseYaml(readFileSync(join(current, GENERATED_COMPOSE_FILE), "utf8"));
    const [volume] = compose.services["data-manager"].volumes;
    expect(volume).toBe(
      "../../../data-manager/applied:/var/lib/openmapx/state/data-manager/applied:ro",
    );
    const mount = join(current, volume.split(":")[0]);
    const read = () => JSON.parse(readFileSync(join(mount, "plan.json"), "utf8"));
    expect(readdirSync(mount)).toEqual(["plan.json"]);
    expect(
      readFileSync(join(current, GENERATED_SECRETS_DIRNAME, "alpha", "PRIVATE_SETTING"), "utf8"),
    ).toContain("synthetic-secret");
    expect(read()).toEqual({
      revisionId: first.revisionId,
      region: "europe/monaco",
      plan: [],
      facts: {
        version: 1,
        enabled: ["alpha", "data-manager"],
        region: "europe/monaco",
        basemap: "build",
        countries: [],
        streetConsumer: false,
        glyphConsumer: false,
      },
    });
    const second = await commit();
    expect(read().revisionId).toBe(second.revisionId);
    await makeGenerationCurrent(infraDir, first.revisionId);
    expect(read().revisionId).toBe(first.revisionId);
  });

  it("keeps what was saved for services that are not enabled, for a later render", async () => {
    const { infraDir } = checkout();
    const saved = {
      serviceConfigs: [{ serviceId: "beta", values: { PUBLIC_SETTING: "kept" } }],
      serviceSecrets: [{ serviceId: "beta", values: { PRIVATE_SETTING: "s3cret" } }],
    };
    await commitConfigurationGeneration({ infraDir, services, input: input(saved) });

    expect(readAppliedConfiguration(infraDir)).toEqual(saved);
    const persisted = JSON.parse(
      readFileSync(join(infraDir, CURRENT_CONFIGURATION, "resolved-config.generated.json"), "utf8"),
    );
    expect(persisted).not.toHaveProperty("integrationConfigs");
    const compose = readFileSync(
      join(infraDir, CURRENT_CONFIGURATION, "docker-compose.generated.yml"),
      "utf8",
    );
    expect(compose).not.toContain("beta:");

    await commitConfigurationGeneration({
      infraDir,
      services,
      input: input({ ...saved, selectedRoots: ["alpha", "beta"] }),
    });
    const enabled = readFileSync(
      join(infraDir, CURRENT_CONFIGURATION, "docker-compose.generated.yml"),
      "utf8",
    );
    expect(enabled).toContain("PUBLIC_SETTING: kept");
    expect(enabled).toContain("PRIVATE_SETTING_FILE");
  });

  it("layers schema defaults under saved values and env references over both", () => {
    const { infraDir } = checkout();
    const tuned = service("alpha");
    tuned.manifest.configSchema = {
      type: "object",
      properties: {
        THREADS: { type: "string", default: "2" },
        CACHE: { type: "string", default: "small" },
        MODE: { type: "string", default: "fast" },
      },
    };
    const { rendered } = renderConfiguration({
      infraDir,
      services: [tuned],
      input: input({
        serviceConfigs: [{ serviceId: "alpha", values: { CACHE: "large" }, envKeys: ["MODE"] }],
      }),
    });
    const document = parseYaml(rendered.composeYaml) as {
      services: { alpha: { environment: Record<string, string> } };
    };
    expect(document.services.alpha.environment).toMatchObject({
      THREADS: "2",
      CACHE: "large",
      MODE: "${SERVICE_ALPHA_MODE:-}",
    });
  });

  describe("required settings", () => {
    const strict = () => {
      const ingest = service("ingest");
      ingest.isBuiltIn = false;
      ingest.extension = { id: "ingest-ext", approvedGrants: [] };
      ingest.manifest.quality = "community";
      ingest.manifest.container.memory = "512m";
      ingest.manifest.configSchema = {
        type: "object",
        required: ["INSTANCE_ID", "API_TOKEN", "REGION"],
        properties: {
          INSTANCE_ID: { type: "string", default: "" },
          API_TOKEN: { type: "string", "x-openmapx-secret": true },
          REGION: { type: "string" },
        },
      };
      return ingest;
    };

    it("names the enabled service and each required key that has no value", () => {
      const { infraDir } = checkout();
      expect(() =>
        renderConfiguration({
          infraDir,
          services: [strict(), ...services],
          input: input({
            selectedRoots: ["ingest"],
            serviceConfigs: [{ serviceId: "ingest", values: { INSTANCE_ID: "" } }],
          }),
        }),
      ).toThrow(
        /Required service settings have no value: ingest \(INSTANCE_ID, API_TOKEN, REGION\)/,
      );
    });

    it("accepts a value, a stored secret or an environment value", () => {
      const { infraDir } = checkout();
      const { rendered } = renderConfiguration({
        infraDir,
        services: [strict(), ...services],
        input: input({
          selectedRoots: ["ingest"],
          serviceConfigs: [
            {
              serviceId: "ingest",
              values: { INSTANCE_ID: "maps.example.test" },
              envKeys: ["REGION"],
            },
          ],
          serviceSecrets: [{ serviceId: "ingest", values: { API_TOKEN: "t".repeat(32) } }],
        }),
      });
      expect(rendered.composeYaml).toContain("INSTANCE_ID: maps.example.test");
    });

    it("does not hold services that are not enabled, or saved values, to it", () => {
      const { infraDir } = checkout();
      // A saved partial configuration of a service that is not enabled is
      // still a well-formed configuration.
      expect(() =>
        renderConfiguration({
          infraDir,
          services: [strict(), ...services],
          input: input({
            selectedRoots: ["alpha"],
            serviceConfigs: [{ serviceId: "ingest", values: { REGION: "eu" } }],
          }),
        }),
      ).not.toThrow();
    });
  });

  it("refuses configuration of a service it does not know", async () => {
    const { infraDir } = checkout();
    await expect(
      commitConfigurationGeneration({
        infraDir,
        services,
        input: input({ serviceConfigs: [{ serviceId: "gamma", values: {} }] }),
      }),
    ).rejects.toThrow(/unknown service: gamma/);
    expect(readAppliedServiceIds(infraDir, services)).toBeNull();
  });
});

describe("desired selection", () => {
  it("takes the operator's env, then the file, then the defaults", () => {
    const { infraDir } = checkout();
    expect(readDesiredSelection(infraDir, {})).toMatchObject({ source: "default" });
    writeServiceSelectionFile(infraDir, ["valhalla", "photon", "valhalla"]);
    expect(readServiceSelectionFile(infraDir)).toEqual(["valhalla", "photon"]);
    expect(readDesiredSelection(infraDir, {})).toEqual({
      source: "file",
      roots: ["valhalla", "photon"],
    });
    expect(readDesiredSelection(infraDir, { OPENMAPX_ENABLED_SERVICES: "osrm" })).toEqual({
      source: "env",
      roots: ["osrm"],
    });
  });

  // biome-ignore lint/suspicious/noTemplateCurlyInString: The test name documents literal Compose default-value syntax.
  it("treats an override that names no service as unset, as `${VAR:-}` passes an unset one", () => {
    const { infraDir } = checkout();
    writeServiceSelectionFile(infraDir, ["valhalla"]);
    for (const value of ["", " ", ","]) {
      expect(readDesiredSelection(infraDir, { OPENMAPX_ENABLED_SERVICES: value })).toEqual({
        source: "file",
        roots: ["valhalla"],
      });
    }
  });

  it("rejects a malformed selection file", () => {
    const { infraDir } = checkout();
    const path = serviceSelectionPath(infraDir);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, '{"selected":"valhalla"}', { mode: 0o600 });
    expect(() => readDesiredSelection(infraDir, {})).toThrow(/expected "selected" array/);
  });
});

describe("making a retained generation current", () => {
  const generationDir = (infraDir: string, revisionId: string) =>
    join(infraDir, CONFIGURATION_GENERATIONS, revisionId);
  function hashTree(path: string): string {
    const digest = createHash("sha256");
    const visit = (directory: string) => {
      for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      )) {
        const child = join(directory, entry.name);
        digest.update(`${child.slice(path.length)}\0`);
        if (entry.isDirectory()) visit(child);
        else digest.update(readFileSync(child));
      }
    };
    visit(path);
    return digest.digest("hex");
  }
  const rootsOf = (infraDir: string, revisionId: string) =>
    (
      JSON.parse(
        readFileSync(join(generationDir(infraDir, revisionId), SERVICE_SELECTION_FILE), "utf8"),
      ) as { selected: string[] }
    ).selected;
  // Beta is routed, so a generation that enables it publishes other routes.
  const routed: LoadedService[] = [
    service("alpha"),
    (() => {
      const beta = service("beta");
      beta.manifest.container.expose = [3000];
      beta.manifest.exposure = { proxy: { enabled: true, pathPrefix: "/beta" } };
      return beta;
    })(),
  ];
  const dynamicFiles = (infraDir: string) => {
    const directory = hostStatePaths(infraDir).traefikDynamic;
    return Object.fromEntries(
      readdirSync(directory)
        .sort()
        .map((name) => [name, readFileSync(join(directory, name)).toString("base64")]),
    );
  };
  async function twoGenerations() {
    const { infraDir } = checkout();
    const g0 = (await commitConfigurationGeneration({ infraDir, services: routed, input: input() }))
      .revisionId;
    const g0Dynamic = dynamicFiles(infraDir);
    const g1 = (
      await commitConfigurationGeneration({
        infraDir,
        services: routed,
        input: input({ selectedRoots: ["alpha", "beta"] }),
      })
    ).revisionId;
    writeServiceSelectionFile(infraDir, ["alpha", "beta"]);
    return { infraDir, g0, g1, g0Dynamic };
  }

  it("moves the pointer back without changing the target generation's bytes", async () => {
    const { infraDir, g0, g1 } = await twoGenerations();
    const before = hashTree(generationDir(infraDir, g0));
    await expect(makeGenerationCurrent(infraDir, g0)).resolves.toEqual({
      previousRevisionId: g1,
      routesRestored: true,
    });
    expect(currentConfigurationGeneration(infraDir)).toBe(g0);
    expect(hashTree(generationDir(infraDir, g0))).toBe(before);
    expect(rootsOf(infraDir, g0)).toEqual(["alpha"]);
    expect(readServiceSelectionFile(infraDir)).toEqual(rootsOf(infraDir, g0));
    expect(readAppliedServiceIds(infraDir, routed)).toEqual(new Set(["alpha"]));
  });

  it("refuses to switch while a restore-instance run is open", async () => {
    const { infraDir, g0, g1 } = await twoGenerations();
    const dynamic = dynamicFiles(infraDir);
    writeRestoreInstanceState(infraDir, {
      version: 1,
      runId: "r1",
      backup: "b1",
      manifestSha256: "a".repeat(64),
      cliRelease: null,
      startedAt: "2026-12-02T09:00:00.000Z",
      steps: {},
      wrote: [],
      lease: null,
      completedAt: null,
    });
    await expect(makeGenerationCurrent(infraDir, g0)).rejects.toThrow(
      restoreInProgressMessage("b1"),
    );
    expect(currentConfigurationGeneration(infraDir)).toBe(g1);
    expect(readServiceSelectionFile(infraDir)).toEqual(["alpha", "beta"]);
    expect(dynamicFiles(infraDir)).toEqual(dynamic);
  });

  it("republishes the Traefik dynamic files the generation published", async () => {
    const { infraDir, g0, g0Dynamic } = await twoGenerations();
    const g1Dynamic = dynamicFiles(infraDir);
    expect(g1Dynamic).not.toEqual(g0Dynamic);
    expect(Object.keys(g0Dynamic)).toContain(TRAEFIK_ROUTES_FILE);
    await makeGenerationCurrent(infraDir, g0);
    expect(dynamicFiles(infraDir)).toEqual(g0Dynamic);
  });

  it("leaves the dynamic directory alone and says so for a generation without stored dynamic files", async () => {
    const { infraDir, g0, g1 } = await twoGenerations();
    rmSync(join(generationDir(infraDir, g0), "traefik"), { recursive: true });
    const g1Dynamic = dynamicFiles(infraDir);
    await expect(makeGenerationCurrent(infraDir, g0)).resolves.toEqual({
      previousRevisionId: g1,
      routesRestored: false,
    });
    expect(currentConfigurationGeneration(infraDir)).toBe(g0);
    expect(dynamicFiles(infraDir)).toEqual(g1Dynamic);
  });

  it("reaches the same end state when run again after an interruption", async () => {
    const { infraDir, g0, g1, g0Dynamic } = await twoGenerations();
    await expect(makeGenerationCurrent(infraDir, g0)).resolves.toEqual({
      previousRevisionId: g1,
      routesRestored: true,
    });
    // As if the first run stopped after moving the pointer.
    writeServiceSelectionFile(infraDir, ["alpha", "beta"]);
    await expect(makeGenerationCurrent(infraDir, g0)).resolves.toEqual({
      previousRevisionId: g0,
      routesRestored: true,
    });
    expect(currentConfigurationGeneration(infraDir)).toBe(g0);
    expect(readServiceSelectionFile(infraDir)).toEqual(rootsOf(infraDir, g0));
    expect(dynamicFiles(infraDir)).toEqual(g0Dynamic);
  });

  it("leaves service-selection.json alone when OPENMAPX_ENABLED_SERVICES sets the selection", async () => {
    const { infraDir, g0 } = await twoGenerations();
    const selection = readFileSync(serviceSelectionPath(infraDir));
    vi.stubEnv("OPENMAPX_ENABLED_SERVICES", "beta");
    try {
      await makeGenerationCurrent(infraDir, g0);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(currentConfigurationGeneration(infraDir)).toBe(g0);
    expect(readFileSync(serviceSelectionPath(infraDir))).toEqual(selection);
  });

  it("follows the deployment settings it is given, not this process's environment", async () => {
    const { infraDir, g0 } = await twoGenerations();
    const selection = readFileSync(serviceSelectionPath(infraDir));
    vi.stubEnv("OPENMAPX_ENABLED_SERVICES", "beta");
    try {
      await makeGenerationCurrent(infraDir, g0, {
        env: { OPENMAPX_ENABLED_SERVICES: "alpha,beta" },
      });
      expect(readFileSync(serviceSelectionPath(infraDir))).toEqual(selection);
      await makeGenerationCurrent(infraDir, g0, { env: {} });
    } finally {
      vi.unstubAllEnvs();
    }
    expect(readServiceSelectionFile(infraDir)).toEqual(rootsOf(infraDir, g0));
  });

  it("refuses a revision that was pruned and changes nothing", async () => {
    const { infraDir, g0 } = await twoGenerations();
    const g2 = (
      await commitConfigurationGeneration({
        infraDir,
        services: routed,
        input: input({ selectedRoots: ["beta"] }),
      })
    ).revisionId;
    writeServiceSelectionFile(infraDir, ["beta"]);
    const g2Dynamic = dynamicFiles(infraDir);
    rmSync(generationDir(infraDir, g0), { recursive: true });
    await expect(makeGenerationCurrent(infraDir, g0)).rejects.toThrow();
    expect(currentConfigurationGeneration(infraDir)).toBe(g2);
    expect(readServiceSelectionFile(infraDir)).toEqual(["beta"]);
    expect(dynamicFiles(infraDir)).toEqual(g2Dynamic);
  });

  const AUTH_A =
    "http:\n  middlewares:\n    basic-auth:\n      basicAuth:\n        users: ['op:a']\n";
  const AUTH_B =
    "http:\n  middlewares:\n    basic-auth:\n      basicAuth:\n        users: ['op:b']\n";
  /** An operator's `auth.yml`, edited by hand outside any commit. */
  function writeOperatorAuth(infraDir: string, text: string) {
    const directory = join(infraDir, "overrides", "services", "traefik", "config", "dynamic");
    mkdirSync(directory, { recursive: true, mode: 0o755 });
    writeFileSync(join(directory, "auth.yml"), text, { mode: 0o600 });
    chmodSync(join(directory, "auth.yml"), 0o600);
  }
  const liveAuth = (infraDir: string) =>
    readFileSync(join(hostStatePaths(infraDir).traefikDynamic, "auth.yml"), "utf8");

  it("keeps an operator's auth.yml as it is now, never the one an older generation published", async () => {
    const { infraDir } = checkout();
    writeOperatorAuth(infraDir, AUTH_A);
    const g0 = (await commitConfigurationGeneration({ infraDir, services: routed, input: input() }))
      .revisionId;
    const g0Routes = readFileSync(
      join(hostStatePaths(infraDir).traefikDynamic, TRAEFIK_ROUTES_FILE),
    );
    expect(liveAuth(infraDir)).toBe(AUTH_A);
    // The generation keeps only what the product publishes.
    expect(existsSync(join(generationDir(infraDir, g0), "traefik", "dynamic", "auth.yml"))).toBe(
      false,
    );
    writeOperatorAuth(infraDir, AUTH_B);
    await commitConfigurationGeneration({
      infraDir,
      services: routed,
      input: input({ selectedRoots: ["alpha", "beta"] }),
    });
    expect(liveAuth(infraDir)).toBe(AUTH_B);
    await expect(makeGenerationCurrent(infraDir, g0)).resolves.toMatchObject({
      routesRestored: true,
    });
    expect(liveAuth(infraDir)).toBe(AUTH_B);
    expect(
      readFileSync(join(hostStatePaths(infraDir).traefikDynamic, TRAEFIK_ROUTES_FILE)),
    ).toEqual(g0Routes);
  });

  it("refuses an unsafe auth.yml before restoring the dynamic files", async () => {
    const { infraDir, g0 } = await twoGenerations();
    const before = dynamicFiles(infraDir);
    writeOperatorAuth(infraDir, AUTH_A);
    chmodSync(join(infraDir, "overrides/services/traefik/config/dynamic/auth.yml"), 0o666);
    await expect(makeGenerationCurrent(infraDir, g0)).rejects.toThrow(/auth.yml/);
    expect(dynamicFiles(infraDir)).toEqual(before);
  });

  it("keeps an operator's auth.yml added after the generation it makes current", async () => {
    const { infraDir, g0, g0Dynamic } = await twoGenerations();
    expect(Object.keys(g0Dynamic)).not.toContain("auth.yml");
    writeOperatorAuth(infraDir, AUTH_B);
    await commitConfigurationGeneration({
      infraDir,
      services: routed,
      input: input({ selectedRoots: ["alpha", "beta"] }),
    });
    await makeGenerationCurrent(infraDir, g0);
    expect(liveAuth(infraDir)).toBe(AUTH_B);
    expect(dynamicFiles(infraDir)).toEqual({
      ...g0Dynamic,
      "auth.yml": Buffer.from(AUTH_B).toString("base64"),
    });
  });

  it("moves the pointer only while it names the expected generation", async () => {
    const { infraDir, g0, g1 } = await twoGenerations();
    const before = dynamicFiles(infraDir);
    const refused = makeGenerationCurrent(infraDir, g0, { expectedCurrentRevisionId: g0 });
    await expect(refused).rejects.toBeInstanceOf(ConfigurationGenerationConflictError);
    await expect(refused).rejects.toMatchObject({ currentRevisionId: g1 });
    expect(currentConfigurationGeneration(infraDir)).toBe(g1);
    expect(readServiceSelectionFile(infraDir)).toEqual(["alpha", "beta"]);
    expect(dynamicFiles(infraDir)).toEqual(before);
    await expect(
      makeGenerationCurrent(infraDir, g0, { expectedCurrentRevisionId: g1 }),
    ).resolves.toEqual({ previousRevisionId: g1, routesRestored: true });
    expect(currentConfigurationGeneration(infraDir)).toBe(g0);
  });

  it("refuses a revision id that names no generation", async () => {
    const { infraDir, g1 } = await twoGenerations();
    await expect(makeGenerationCurrent(infraDir, `cfg1_${"z".repeat(43)}`)).rejects.toThrow();
    await expect(makeGenerationCurrent(infraDir, "../generations")).rejects.toThrow();
    expect(currentConfigurationGeneration(infraDir)).toBe(g1);
    expect(readServiceSelectionFile(infraDir)).toEqual(["alpha", "beta"]);
  });
});

describe("stack compose arguments", () => {
  it("adds fixed bases to existing generations without modifying their bytes and rejects forged bases", async () => {
    const host = await composePathHost();
    roots.push(host.root);
    const composeHash = host.hash(host.firstCompose),
      secretHash = host.hash(host.secretFile(host.firstCompose));
    const base = configurationGenerationBasePath(host.infraDir, host.first.revisionId);
    rmSync(base);
    expect(() => host.currentArgs()).toThrow();
    await initializeConfigurationGenerations(host.infraDir);
    expect(realpathSync(base)).toBe(realpathSync(join(host.infraDir, CURRENT_CONFIGURATION)));
    expect(host.currentArgs()).toContain(base);
    expect(host.hash(host.firstCompose)).toBe(composeHash);
    expect(host.hash(host.secretFile(host.firstCompose))).toBe(secretHash);
    rmSync(base);
    symlinkSync("current", base);
    expect(() => host.currentArgs()).toThrow("Unsafe generation Compose base");
    await expect(initializeConfigurationGenerations(host.infraDir)).rejects.toThrow(
      "Unsafe generation Compose base",
    );
    expect(host.hash(host.firstCompose)).toBe(composeHash);
    expect(host.hash(host.secretFile(host.firstCompose))).toBe(secretHash);
  });

  it.runIf(installedCompose)(
    "resolves real rendered current and retained paths without redirecting generation secrets",
    async () => {
      const host = await composePathHost();
      roots.push(host.root);
      const originalBytes = host.hash(host.firstCompose),
        originalSecret = host.hash(host.secretFile(host.firstCompose));
      const oldArgs = host.currentArgs();
      for (const noEnv of [false, true]) {
        const result = host.config(oldArgs, noEnv);
        expect(result.status, "real Compose must validate production-rendered env_file paths").toBe(
          0,
        );
        if (!result.model) throw Error("Real Compose fixture acquisition failed");
        expect(Object.values(host.pathChecks(result.model, host.firstCompose)).every(Boolean)).toBe(
          true,
        );
      }
      await host.commit("second");
      const nextCompose = realpathSync(host.stack.composePath);
      expect(host.sameFile(host.secretFile(host.firstCompose), host.secretFile(nextCompose))).toBe(
        false,
      );
      for (const [args, file] of [
        [oldArgs, host.firstCompose],
        [host.retainedArgs(), host.firstCompose],
        [host.currentArgs(), nextCompose],
      ] as const) {
        const result = host.config(args);
        expect(result.status).toBe(0);
        if (!result.model) throw Error("Real Compose fixture acquisition failed");
        expect(Object.values(host.pathChecks(result.model, file)).every(Boolean)).toBe(true);
      }
      expect(host.hash(host.firstCompose)).toBe(originalBytes);
      expect(host.hash(host.secretFile(host.firstCompose))).toBe(originalSecret);
    },
  );

  it("addresses the stack as one project with the deployment environment", () => {
    const paths = {
      infraDir: "/stack",
      composePath: `/stack/${CURRENT_CONFIGURATION}/docker-compose.generated.yml`,
    };
    expect(stackComposeArgs(paths, () => true)).toEqual([
      "compose",
      "--env-file",
      "/stack/.env",
      "-f",
      `/stack/${CURRENT_CONFIGURATION}/docker-compose.generated.yml`,
    ]);
    expect(stackComposeArgs(paths, () => false)).toEqual([
      "compose",
      "-f",
      `/stack/${CURRENT_CONFIGURATION}/docker-compose.generated.yml`,
    ]);
  });
});

it("retains closed platform ownership through a generation without exporting secrets", async () => {
  const { infraDir } = checkout();
  const platform = {
    version: 1 as const,
    domain: { source: "database" as const, value: "adopted.example.test" },
    defaultRegion: { source: "database" as const, value: "europe/germany" },
  };
  await commitConfigurationGeneration({
    infraDir,
    services,
    input: input({ domain: "adopted.example.test", platform }),
  });
  expect(readAppliedConfiguration(infraDir).platform).toEqual(platform);
  const config = JSON.parse(
    readFileSync(join(infraDir, CURRENT_CONFIGURATION, "resolved-config.generated.json"), "utf8"),
  );
  expect(config.platform).toEqual(platform);
  expect(config.version).toBe(1);
  expect(config).not.toHaveProperty("serviceSecrets");
});

it("refuses a resolved configuration of another format version", async () => {
  const { infraDir } = checkout();
  await commitConfigurationGeneration({ infraDir, services, input: input() });
  const path = realpathSync(
    join(infraDir, CURRENT_CONFIGURATION, "resolved-config.generated.json"),
  );
  const config = JSON.parse(readFileSync(path, "utf8"));
  chmodSync(path, 0o600);
  writeFileSync(path, JSON.stringify({ ...config, version: 2 }));
  chmodSync(path, 0o400);
  expect(() => readAppliedConfiguration(infraDir)).toThrow(
    "resolved-config.generated.json is not a version 1 resolved configuration",
  );
});

it("keeps host-owned Compose interpolation equivalent to legacy generations", () => {
  const { infraDir } = checkout();
  const manifest = service("alpha");
  manifest.manifest.container.environment = {
    ORIGIN: "https://${DOMAIN:-localhost}",
    ACME: "${ACME_EMAIL:-admin@example.com}",
  };
  const before = renderConfiguration({ infraDir, services: [manifest], input: input() });
  const after = renderConfiguration({
    infraDir,
    services: [manifest],
    input: input({
      platform: { version: 1, domain: { source: "host" }, acmeEmail: { source: "host" } },
    }),
  });
  expect(after.rendered.composeYaml).toBe(before.rendered.composeYaml);
});

it("reads the container log driver from the deployment's settings when they are given", () => {
  const { infraDir } = checkout();
  const logging = (env: Record<string, string>) =>
    (
      parseYaml(
        renderConfiguration({ infraDir, services: [service("alpha")], input: input(), env })
          .rendered.composeYaml,
      ) as { services: { alpha: { logging?: unknown } } }
    ).services.alpha.logging;
  expect(logging({})).toEqual({
    driver: "local",
    options: { "max-size": "20m", "max-file": "5" },
  });
  expect(logging({ OPENMAPX_CONTAINER_LOGGING: "daemon" })).toBeUndefined();
});

it("renders the same configuration regardless of deployment or supplied export keys", () => {
  const { infraDir } = checkout();
  const options = { infraDir, services, input: input() };
  const expected = renderConfiguration(options).rendered.composeYaml;
  const recipient = "age15qyctna69jk6y9xrxrrmnztlrrheq967m2r0je5vjchgmn5kzdhq4yx5vz";
  const tag = "age1tag1qv5y6u5hhnssv26swkdtleqf9efh38wzuuxrz4nm5rz75re5t9l2xh5gndj";
  const hybrid = readFileSync(
    join(import.meta.dirname, "fixtures", "portable", "fixture-identity-pq.txt"),
    "utf8",
  ).match(/^# public key: (age1pq1\S+)$/m)?.[1] as string;
  for (const value of [
    recipient,
    `${recipient},bad-key`,
    `${recipient.slice(0, -1)}q`,
    tag,
    `${recipient},${hybrid}`,
  ]) {
    writeFileSync(join(infraDir, ".env"), `BACKUP_RECIPIENTS=${value}\n`, { mode: 0o600 });
    expect(renderConfiguration(options).rendered.composeYaml).toBe(expected);
    expect(
      renderConfiguration({ ...options, env: { BACKUP_RECIPIENTS: value } }).rendered.composeYaml,
    ).toBe(expected);
  }
});

it("refuses export keys in a generation or an API service setting", () => {
  const { infraDir } = checkout();
  const agent = service("api");
  agent.manifest = JSON.parse(
    readFileSync(join(import.meta.dirname, "../../../../../services/api/service.json"), "utf8"),
  );
  const options = { infraDir, services: [agent] };
  const render = (overrides: Partial<ConfigurationInput>) =>
    renderConfiguration({
      ...options,
      input: input({ selectedRoots: ["api"], ...overrides }),
    });
  for (const backupRecipients of [{ source: "host" }, { source: "database", value: [] }]) {
    const platform = { version: 1 as const, backupRecipients };
    expect(() => render({ platform })).toThrow(/backupRecipients/);
  }
  expect(() =>
    render({
      serviceConfigs: [{ serviceId: "api", values: { BACKUP_RECIPIENTS: "override" } }],
    }),
  ).toThrow(/Configuration of api does not match/);
  expect(() =>
    render({
      serviceConfigs: [{ serviceId: "api", values: {}, envKeys: ["BACKUP_RECIPIENTS"] }],
    }),
  ).toThrow(/bad env reference/);
});

it("refuses stale recipient ownership when reading an applied generation", async () => {
  const { infraDir } = checkout();
  await commitConfigurationGeneration({ infraDir, services, input: input() });
  const path = realpathSync(
    join(infraDir, CURRENT_CONFIGURATION, "resolved-config.generated.json"),
  );
  const config = JSON.parse(readFileSync(path, "utf8"));
  const platform = { version: 1, backupRecipients: { source: "database", value: [] } };
  chmodSync(path, 0o600);
  writeFileSync(path, JSON.stringify({ ...config, platform }));
  chmodSync(path, 0o400);
  expect(() => readAppliedConfiguration(infraDir)).toThrow(/backupRecipients/);
  expect(() => readAppliedPlatformConfiguration(infraDir)).toThrow(/backupRecipients/);
  await expect(
    commitConfigurationGeneration({ infraDir, services, input: input() }),
  ).rejects.toThrow(/backupRecipients/);
});

it("rejects invalid host retention before publishing the first generation", async () => {
  const { infraDir } = checkout();
  const options = {
    infraDir,
    services,
    input: input(),
  };
  vi.stubEnv("RETENTION_BACKUP_DAYS", "0");
  try {
    await expect(commitConfigurationGeneration(options)).rejects.toThrow(/RETENTION_BACKUP_DAYS/);
    expect(currentConfigurationGeneration(infraDir)).toBeNull();
    await commitConfigurationGeneration({ ...options, env: { RETENTION_BACKUP_DAYS: "14" } });
    expect(currentConfigurationGeneration(infraDir)).not.toBeNull();
  } finally {
    vi.unstubAllEnvs();
  }
});

it("keeps the shorter local expiry when a host limit is lowered and raised between prunes", async () => {
  const { infraDir } = checkout();
  const commit = (
    days: number,
    expectedCurrentRevisionId?: string | null,
    beforeCommit?: () => Promise<void>,
  ) => {
    writeFileSync(join(infraDir, ".env"), `RETENTION_BACKUP_DAYS=${days}\n`, { mode: 0o600 });
    return commitConfigurationGeneration({
      infraDir,
      services,
      input: input(),
      env: { RETENTION_BACKUP_DAYS: String(days) },
      expectedCurrentRevisionId,
      beforeCommit,
    });
  };
  const backup = (name: string) => {
    const directory = join(infraDir, "backups", name);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = join(directory, "manifest.json");
    const manifest = {
      formatVersion: 1,
      name,
      createdAt: "2026-12-01T04:05:00.000Z",
      expiresAt: "2026-12-31T04:05:00.000Z",
      scope: "instance",
      labels: {},
      services: [],
    };
    writeFileSync(file, JSON.stringify(manifest), { mode: 0o600 });
    return () => JSON.parse(readFileSync(file, "utf8")).expiresAt;
  };
  const original = await commit(30);
  const firstExpiry = backup("before");
  await expect(commit(1, null)).rejects.toMatchObject({
    result: { outcome: "not_committed", reason: "conflict" },
  });
  expect(firstExpiry()).toBe("2026-12-31T04:05:00.000Z");
  const shorter = await commit(7, original.revisionId);
  expect(firstExpiry()).toBe("2026-12-08T04:05:00.000Z");
  // A second manifest only appears after the shorter policy is committed.
  const secondExpiry = backup("during");
  await commit(60, shorter.revisionId);
  expect(firstExpiry()).toBe("2026-12-08T04:05:00.000Z");
  expect(secondExpiry()).toBe("2026-12-08T04:05:00.000Z");
  const previous = currentConfigurationGeneration(infraDir);
  await expect(
    commit(5, previous, async () => {
      throw new Error("interrupted before publication");
    }),
  ).rejects.toThrow("interrupted before publication");
  expect(currentConfigurationGeneration(infraDir)).toBe(previous);
  expect(firstExpiry()).toBe("2026-12-06T04:05:00.000Z");
  await commit(60, previous);
  expect(firstExpiry()).toBe("2026-12-06T04:05:00.000Z");
});

it("records Compose's host retention even if the agent or release helper has an old value", async () => {
  const { infraDir } = checkout();
  vi.stubEnv("RETENTION_BACKUP_DAYS", "1");
  try {
    for (const [file, days] of [
      ["RETENTION_BACKUP_DAYS=60\n", 60],
      ["DOMAIN=maps.example.org\n", 30],
    ] as const) {
      writeFileSync(join(infraDir, ".env"), file, { mode: 0o600 });
      for (const env of [undefined, { RETENTION_BACKUP_DAYS: "2" }]) {
        const { revisionId } = await commitConfigurationGeneration({
          infraDir,
          services,
          input: input(),
          env,
        });
        expect(readGenerationEnvironmentRecord(infraDir, revisionId).backupRetentionDays).toBe(
          days,
        );
      }
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

it("refuses to publish a new generation when the previous backup age cannot be established", async () => {
  const { infraDir } = checkout();
  writeFileSync(join(infraDir, ".env"), "RETENTION_BACKUP_DAYS=30\n", { mode: 0o600 });
  const { revisionId } = await commitConfigurationGeneration({
    infraDir,
    services,
    input: input(),
  });
  const record = join(infraDir, CONFIGURATION_GENERATIONS, revisionId, GENERATION_ENV_RECORD_FILE);
  const valid = JSON.parse(readFileSync(record, "utf8"));
  chmodSync(record, 0o600);
  for (const days of [undefined, 0, 0.5, 36501, "30", 31]) {
    writeFileSync(record, JSON.stringify({ ...valid, backupRetentionDays: days }));
    await expect(
      commitConfigurationGeneration({ infraDir, services, input: input() }),
    ).rejects.toThrow();
    expect(currentConfigurationGeneration(infraDir)).toBe(revisionId);
  }
  rmSync(record);
  await expect(
    commitConfigurationGeneration({ infraDir, services, input: input() }),
  ).rejects.toThrow();
  expect(currentConfigurationGeneration(infraDir)).toBe(revisionId);
});

it.each([{ source: "database", value: 60 }, { source: "host" }])(
  "refuses backup age in a platform generation (%j)",
  async (backupRetentionDays) => {
    const { infraDir } = checkout();
    const platform = { version: 1 as const, backupRetentionDays };
    await expect(
      commitConfigurationGeneration({ infraDir, services, input: input({ platform }) }),
    ).rejects.toThrow(/backupRetentionDays/);
    expect(currentConfigurationGeneration(infraDir)).toBeNull();
  },
);

describe("a secret setting value", () => {
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a value that looks like Compose interpolation
  const value = 'a$b ${HOME} "q"\nnext line ?x=1&y=#%2F@:';

  it("reads a secret only from the host file on each render and forgets a removed override", async () => {
    const { infraDir } = checkout();
    const env = join(infraDir, ".env");
    const render = async () => {
      const next = await commitConfigurationGeneration({
        infraDir,
        services: [...services, service("api")],
        input: input({ ...readAppliedConfiguration(infraDir), selectedRoots: ["alpha", "api"] }),
      });
      const dir = join(infraDir, CONFIGURATION_GENERATIONS, next.revisionId);
      const compose = readFileSync(join(dir, GENERATED_COMPOSE_FILE), "utf8");
      expect(compose).not.toContain("SERVICE_ALPHA_PRIVATE_SETTING");
      expect(compose).not.toContain("private-marker");
      return join(dir, GENERATED_SECRETS_DIRNAME, "alpha", "PRIVATE_SETTING");
    };
    writeFileSync(env, "SERVICE_ALPHA_PRIVATE_SETTING='private-marker #1'\n", { mode: 0o600 });
    const old = await render();
    writeFileSync(env, "SERVICE_ALPHA_PRIVATE_SETTING=private-marker2\n");
    expect(readFileSync(await render(), "utf8")).toBe("private-marker2");
    expect(readFileSync(old, "utf8")).toBe("private-marker #1");
    writeFileSync(env, "");
    expect(existsSync(await render())).toBe(false);
  });

  it("requires a private .env only when it supplies declared credentials", () => {
    const { infraDir } = checkout();
    const env = join(infraDir, ".env");
    const render = () => renderConfiguration({ infraDir, services, input: input() });
    writeFileSync(env, "SERVICE_ALPHA_OTHER=value\n");
    chmodSync(env, 0o644);
    expect(render).not.toThrow();
    writeFileSync(env, "SERVICE_ALPHA_PRIVATE_SETTING=marker\n");
    for (const mode of [0o640, 0o604]) {
      chmodSync(env, mode);
      expect(render).toThrow(/chmod 600/);
    }
    chmodSync(env, 0o600);
    expect(render).not.toThrow();
  });

  it("rejects a host credential that also names another service's plain setting", () => {
    const { infraDir } = checkout();
    const other = service("alpha-private");
    other.manifest.configSchema = { type: "object", properties: { SETTING: { type: "string" } } };
    const { rendered } = renderConfiguration({
      infraDir,
      services: [...services, other, service("api")],
      input: input({ selectedRoots: ["api"] }),
    });
    expect(rendered.composeYaml).not.toContain("SERVICE_ALPHA_PRIVATE_SETTING");
    writeFileSync(join(infraDir, ".env"), "SERVICE_ALPHA_PRIVATE_SETTING=private-marker\n", {
      mode: 0o600,
    });
    expect(() =>
      renderConfiguration({ infraDir, services: [...services, other], input: input() }),
    ).toThrow(/^Ambiguous service credential variable SERVICE_ALPHA_PRIVATE_SETTING$/);
  });

  it("rejects mismatched Dawarich secret copies without disclosing them", () => {
    const { infraDir } = checkout();
    const bundle = ["dawarich-app", "dawarich-sidekiq", "dawarich-postgis"].map(service);
    const render = () =>
      renderConfiguration({
        infraDir,
        services: bundle,
        input: input({ selectedRoots: bundle.map((s) => s.manifest.id) }),
      });
    const entries = ["APP", "SIDEKIQ"].flatMap((id) =>
      ["DATABASE_PASSWORD", "SECRET_KEY_BASE", "OIDC_CLIENT_SECRET"].map(
        (key) => `SERVICE_DAWARICH_${id}_${key}=synthetic-${key}`,
      ),
    );
    for (const s of bundle)
      s.manifest.configSchema = {
        type: "object",
        properties: Object.fromEntries(
          ["DATABASE_PASSWORD", "SECRET_KEY_BASE", "OIDC_CLIENT_SECRET", "POSTGRES_PASSWORD"].map(
            (key) => [key, { type: "string", "x-openmapx-secret": true }],
          ),
        ),
      };
    const env = join(infraDir, ".env");
    const write = (db: string) =>
      writeFileSync(
        env,
        [...entries, `SERVICE_DAWARICH_POSTGIS_POSTGRES_PASSWORD=${db}`].join("\n"),
        { mode: 0o600 },
      );
    write("not-matching");
    expect(render).toThrow(
      /^Set matching Dawarich database, Rails and OIDC credentials in infra\/docker\/\.env$/,
    );
    write("synthetic-DATABASE_PASSWORD");
    expect(render().rendered.composeYaml).not.toContain("synthetic-");
  });

  it("reaches the container as the exact bytes, in its secret file and never in the Compose file", async () => {
    const { infraDir } = checkout();
    const committed = await commitConfigurationGeneration({
      infraDir,
      services,
      input: input({
        serviceSecrets: [{ serviceId: "alpha", values: { PRIVATE_SETTING: value } }],
      }),
    });
    const generation = join(infraDir, CONFIGURATION_GENERATIONS, committed.revisionId);
    expect(
      readFileSync(join(generation, GENERATED_SECRETS_DIRNAME, "alpha", "PRIVATE_SETTING"), "utf8"),
    ).toBe(value);
    const compose = readFileSync(join(generation, GENERATED_COMPOSE_FILE), "utf8");
    expect(compose).not.toContain("next line");
    expect(compose).toContain("PRIVATE_SETTING_FILE: /run/secrets/PRIVATE_SETTING");
  });
});

describe("extensions subnet", () => {
  const renderApi = (infraDir: string, extensionsSubnet?: string) =>
    renderConfiguration({
      infraDir,
      services: [...services, service("api")],
      input: input({ selectedRoots: ["api"] }),
      ...(extensionsSubnet ? { extensionsSubnet } : {}),
    });
  const rendered = (result: ReturnType<typeof renderApi>) => {
    const doc = parseYaml(result.rendered.composeYaml) as {
      services: Record<string, { environment?: Record<string, string> }>;
      networks: Record<string, { ipam?: { config: Array<{ subnet: string }> } }>;
    };
    return {
      network: doc.networks["openmapx-extensions"]?.ipam?.config[0]?.subnet,
      api: doc.services.api?.environment?.OPENMAPX_EXTENSIONS_SUBNET,
    };
  };

  it("takes the subnet from .env on every render, never from this process's environment", () => {
    const { infraDir } = checkout();
    vi.stubEnv("OPENMAPX_EXTENSIONS_SUBNET", "10.77.0.0/24");
    try {
      expect(rendered(renderApi(infraDir))).toEqual({
        network: "10.231.0.0/24",
        api: "10.231.0.0/24",
      });
      writeFileSync(join(infraDir, ".env"), 'OPENMAPX_EXTENSIONS_SUBNET="10.99.0.0/24"\n', {
        mode: 0o600,
      });
      expect(rendered(renderApi(infraDir))).toEqual({
        network: "10.99.0.0/24",
        api: "10.99.0.0/24",
      });
      writeFileSync(join(infraDir, ".env"), "OPENMAPX_EXTENSIONS_SUBNET=10.98.0.0/24\n", {
        mode: 0o600,
      });
      expect(rendered(renderApi(infraDir))).toEqual({
        network: "10.98.0.0/24",
        api: "10.98.0.0/24",
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("uses a subnet the caller passes for both", () => {
    const { infraDir } = checkout();
    expect(rendered(renderApi(infraDir, "192.168.4.0/24"))).toEqual({
      network: "192.168.4.0/24",
      api: "192.168.4.0/24",
    });
  });
});

describe("capability tokens", () => {
  const key = capabilitySecretKey("road-conditions-feed", "openconditions");
  const renderWithToken = (serviceId: string) => {
    const { infraDir } = checkout();
    return renderConfiguration({
      infraDir,
      services: [...services, service(serviceId)],
      input: input({
        selectedRoots: [serviceId],
        serviceSecrets: [{ serviceId, values: { [key]: "token" } }],
      }),
    });
  };

  it("accepts a capability token as a secret of a platform consumer", () => {
    expect(renderWithToken("data-manager").context.serviceSecretKeys?.get("data-manager")).toEqual([
      key,
    ]);
  });

  it("refuses it for any other service", () => {
    expect(() => renderWithToken("tileserver")).toThrow("is not a secret field");
  });
});

describe("provisioned database credentials", () => {
  const demo: LoadedService = {
    manifest: {
      id: "demo",
      name: "demo",
      version: "1.0.0",
      platform: "1.0",
      quality: "community",
      container: {
        image: "ghcr.io/example/demo",
        tag: "1.0.0",
        digest: `sha256:${"a".repeat(64)}`,
        memory: "256m",
      },
      requests: {
        platformServices: ["postgis"],
        database: { roles: [{ name: "demo_writer", privileges: ["create-schema:demo"] }] },
      },
    } as LoadedService["manifest"],
    directory: "/community/demo",
    isBuiltIn: false,
    enabled: false,
    extension: {
      id: "demo-ext",
      approvedGrants: ["database-role:demo_writer", "platform-service:postgis"],
    },
  };
  const password = "ab".repeat(32);
  function writeRoleState(infraDir: string): void {
    const directory = hostStatePaths(infraDir).extensionDatabase;
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(directory, "demo_writer.json"),
      `${JSON.stringify({
        version: 1,
        role: "demo_writer",
        extensionId: "demo-ext",
        password,
        schemas: ["demo"],
        searchPath: ["demo", "extensions"],
        provisionedAt: new Date().toISOString(),
      })}\n`,
      { mode: 0o600 },
    );
  }

  it("mounts a provisioned key although the schema does not declare it", () => {
    const { infraDir } = checkout();
    const { context, rendered } = renderConfiguration({
      infraDir,
      services: [...services, demo],
      input: input({ selectedRoots: ["demo"] }),
    });
    expect(context.serviceSecretKeys?.get("demo")).toEqual(["DATABASE_URL"]);
    const compose = parseYaml(rendered.composeYaml) as {
      services: Record<string, { environment?: Record<string, string> }>;
    };
    expect(compose.services.demo?.environment?.DATABASE_URL_FILE).toBe("/run/secrets/DATABASE_URL");
  });

  it("drops a provisioned key read back from the previous generation instead of refusing it", () => {
    const { infraDir } = checkout();
    expect(() =>
      renderConfiguration({
        infraDir,
        services: [...services, demo],
        input: input({
          selectedRoots: ["demo"],
          serviceSecrets: [{ serviceId: "demo", values: { DATABASE_URL: "stale" } }],
        }),
      }),
    ).not.toThrow();
  });

  it("fails the commit when an enabled service's role has no state", async () => {
    const { infraDir } = checkout();
    await expect(
      commitConfigurationGeneration({
        infraDir,
        services: [...services, demo],
        input: input({ selectedRoots: ["demo"] }),
      }),
    ).rejects.toThrow('Database role "demo_writer" of service "demo" is not provisioned');
  });

  it("writes the connection string into the generation, not into the compose file", async () => {
    const { infraDir } = checkout();
    writeRoleState(infraDir);
    const committed = await commitConfigurationGeneration({
      infraDir,
      services: [...services, demo],
      input: input({ selectedRoots: ["demo"] }),
    });
    const generation = join(infraDir, CONFIGURATION_GENERATIONS, committed.revisionId);
    expect(
      readFileSync(join(generation, GENERATED_SECRETS_DIRNAME, "demo", "DATABASE_URL"), "utf8"),
    ).toBe(`postgresql://demo_writer:${password}@openmapx-postgis:5432/openmapx`);
    expect(readFileSync(join(generation, GENERATED_COMPOSE_FILE), "utf8")).not.toContain(password);
    // A later render from what the generation holds keeps working.
    await commitConfigurationGeneration({
      infraDir,
      services: [...services, demo],
      input: input({ ...readAppliedConfiguration(infraDir), selectedRoots: ["demo"] }),
    });
  });

  it("commits the other services when one extension's role state cannot be read", async () => {
    const { infraDir } = checkout();
    writeRoleState(infraDir);
    const file = join(hostStatePaths(infraDir).extensionDatabase, "demo_writer.json");
    chmodSync(file, 0o644);
    const dependent: LoadedService = {
      ...demo,
      manifest: {
        ...demo.manifest,
        id: "dependent",
        requests: {},
        container: { ...demo.manifest.container, dependsOn: [{ service: "demo" }] },
      },
    };
    const installed = [...services, demo, dependent];
    const committed = await commitConfigurationGeneration({
      infraDir,
      services: installed,
      input: input({ selectedRoots: ["alpha", "demo", "dependent"] }),
    });
    const generation = join(infraDir, CONFIGURATION_GENERATIONS, committed.revisionId);
    const yaml = readFileSync(join(generation, GENERATED_COMPOSE_FILE), "utf8");
    const document = parseYaml(yaml) as { services: Record<string, unknown> };
    expect(Object.keys(document.services)).toEqual(["alpha"]);
    expect(readAppliedServiceIds(infraDir, installed)).toEqual(new Set(["alpha"]));
    expect(yaml).not.toContain("DATABASE_URL");
    expect(committed.enabledServiceIds).not.toContain("demo");
    expect(existsSync(join(generation, GENERATED_SECRETS_DIRNAME, "demo", "DATABASE_URL"))).toBe(
      false,
    );
    expect(committed.warnings).toContainEqual(
      `The database role state of extension "demo-ext" cannot be read (role demo_writer, ${file}), so service demo is omitted from Compose; give the file back to the instance owner with mode 0600, or provision the extension's roles again`,
    );
  });

  it("skips a disabled service's role", async () => {
    const { infraDir } = checkout();
    await expect(
      commitConfigurationGeneration({ infraDir, services: [...services, demo], input: input() }),
    ).resolves.toBeDefined();
  });
});

it("reads only frozen generated service IDs", async () => {
  const { infraDir } = checkout(),
    generation = await commitConfigurationGeneration({
      infraDir,
      services,
      input: input({ selectedRoots: ["alpha"] }),
    });
  const { readAppliedComposeServiceIds } = await import("../configuration-generation");
  expect(readAppliedComposeServiceIds(infraDir, generation.revisionId)).toEqual(["alpha"]);
  expect(() => readAppliedComposeServiceIds(infraDir, `cfg1_${"x".repeat(43)}`)).toThrow(
    /revision/,
  );
});

describe("release pins in the generation", () => {
  const pinned = [service("api"), service("data-manager"), service("alpha")];
  const manifest = (release: string, digit: string): ReleaseManifest => ({
    schemaVersion: 1,
    release,
    images: Object.fromEntries(
      RELEASE_IMAGE_NAMES.map((name) => [
        name,
        `ghcr.io/openmapx/${name}@sha256:${digit.repeat(64)}`,
      ]),
    ) as ReleaseManifest["images"],
    ...releaseProvenance(),
    databaseMigrationHead: { tag: "0064_example", when: 1794754360788 },
    // A later digit is a later release.
    sourceSequence: Number(digit),
  });
  const compose = (infraDir: string) =>
    parseYaml(
      readFileSync(join(infraDir, CURRENT_CONFIGURATION, "docker-compose.generated.yml"), "utf8"),
    ) as { services: Record<string, { image: string; environment?: Record<string, string> }> };
  const commit = (infraDir: string, release?: ReleaseManifest | null) =>
    commitConfigurationGeneration({
      infraDir,
      services: pinned,
      input: input({ selectedRoots: ["api", "data-manager", "alpha"] }),
      ...(release !== undefined ? { release } : {}),
    });

  it("renders the release's images into the compose file and keeps its manifest", async () => {
    const { infraDir } = checkout();
    const first = manifest("release-1", "1");
    await commit(infraDir, first);
    const rendered = compose(infraDir);
    expect(rendered.services.api?.image).toBe(first.images.api);
    expect(rendered.services["data-manager"]?.image).toBe(first.images["data-manager"]);
    // Release images reach services only as their own image, never as environment.
    expect(
      Object.values(rendered.services["data-manager"]?.environment ?? {}).filter((value) =>
        Object.values(first.images).includes(value),
      ),
    ).toEqual([]);
    // A service the release does not cover keeps its manifest's image.
    expect(rendered.services.alpha?.image).toBe("example/alpha:1");
    expect(readAppliedRelease(infraDir)).toEqual({
      manifest: first,
      manifestDigest: releaseManifestDigest(first),
      ociDigest: null,
    });
    expect(
      readFileSync(join(infraDir, CURRENT_CONFIGURATION, "release-manifest.json"), "utf8"),
    ).toBe(canonicalReleaseManifest(first));
  });

  it("reports the pinned release's version unless the operator sets OPENMAPX_VERSION", () => {
    const { infraDir } = checkout();
    const api = service("api");
    api.manifest.container.environment = { OPENMAPX_VERSION: "${OPENMAPX_VERSION:-1.0}" };
    const render = (release: ReleaseManifest | null) =>
      (
        parseYaml(
          renderConfiguration({
            infraDir,
            services: [api],
            input: input({ selectedRoots: ["api"] }),
            release,
          }).rendered.composeYaml,
        ) as { services: { api: { environment: Record<string, string> } } }
      ).services.api.environment.OPENMAPX_VERSION;
    expect(render(manifest("release-7", "7"))).toBe("${OPENMAPX_VERSION:-release-7}");
    expect(
      render({ ...manifest("v1.2.0", "7"), product: { version: "1.2.0" } } as ReleaseManifest),
    ).toBe("${OPENMAPX_VERSION:-1.2.0}");
    expect(render(null)).toBe("${OPENMAPX_VERSION:-1.0}");
  });

  it("keeps the applied pins when a render names no release, and drops them on null", async () => {
    const { infraDir } = checkout();
    const first = manifest("release-1", "1");
    await commit(infraDir, first);
    await commit(infraDir);
    expect(readAppliedRelease(infraDir)?.manifest.release).toBe("release-1");
    expect(compose(infraDir).services.api?.image).toBe(first.images.api);
    await commit(infraDir, null);
    expect(readAppliedRelease(infraDir)).toBeNull();
    expect(compose(infraDir).services.api?.image).toBe("example/api:1");
    expect(compose(infraDir).services["data-manager"]?.environment).toEqual({
      OPENMAPX_CAPABILITY_ENDPOINTS: "{}",
    });
  });

  it("targets the newest generation applied with an older release, and what it was rendered from", async () => {
    const { infraDir } = checkout();
    const first = await commit(infraDir, manifest("release-1", "1"));
    expect(readPreviousReleaseGeneration(infraDir, first.revisionId)).toBeNull();
    const second = await commit(infraDir, manifest("release-2", "2"));
    // Any later render keeps the release, so the target stays the first generation.
    const rendered = await commit(infraDir);
    expect(readPreviousReleaseGeneration(infraDir, second.revisionId)).toBe(first.revisionId);
    expect(readPreviousReleaseGeneration(infraDir, rendered.revisionId)).toBe(first.revisionId);
    expect(readGenerationConfiguration(infraDir, first.revisionId)).toMatchObject({
      domain: "maps.example.test",
      selectedRoots: ["api", "data-manager", "alpha"],
      release: manifest("release-1", "1"),
    });
    expect(readGenerationRelease(infraDir, first.revisionId)?.manifest.release).toBe("release-1");
    // Back on the older release, the newer generations are never a target.
    const rolledBack = await commit(infraDir, manifest("release-1", "1"));
    expect(readPreviousReleaseGeneration(infraDir, rolledBack.revisionId)).toBeNull();
    // A third release targets the newest generation of an older one.
    const third = await commit(infraDir, manifest("release-3", "3"));
    expect(readPreviousReleaseGeneration(infraDir, third.revisionId)).toBe(rolledBack.revisionId);
  });

  it("finds no target when every retained generation pins the applied release", async () => {
    const { infraDir } = checkout();
    await commit(infraDir, manifest("release-1", "1"));
    const again = await commit(infraDir);
    expect(readPreviousReleaseGeneration(infraDir, again.revisionId)).toBeNull();
  });

  it("reads the registry digest of the applied release from the cache", async () => {
    const { infraDir } = checkout();
    const appliedManifest = manifest("release-1", "1");
    cacheReleaseManifest(infraDir, appliedManifest, { ociDigest: `sha256:${"e".repeat(64)}` });
    const { revisionId } = await commit(infraDir, appliedManifest);
    expect(readGenerationRelease(infraDir, revisionId)).toMatchObject({
      manifestDigest: releaseManifestDigest(appliedManifest),
      ociDigest: "e".repeat(64),
    });
  });

  it("keeps the release's registry digest in the generation after the cache evicted it", async () => {
    const { infraDir } = checkout();
    const appliedManifest = manifest("release-1", "1");
    const digest = releaseManifestDigest(appliedManifest);
    cacheReleaseManifest(infraDir, appliedManifest, { ociDigest: `sha256:${"e".repeat(64)}` });
    const { revisionId } = await commit(infraDir, appliedManifest);
    utimesSync(join(releaseCacheDirectory(infraDir), `${digest}.json`), 0, 0);
    for (let index = 0; index < 64; index += 1)
      cacheReleaseManifest(infraDir, manifest(`release-later-${index}`, "2"), {
        ociDigest: null,
      });
    expect(readCachedReleaseOciDigest(infraDir, digest)).toBeNull();
    expect(readGenerationRelease(infraDir, revisionId)?.ociDigest).toBe("e".repeat(64));
  });

  it("records the registry digest a committer names, over the cache's", async () => {
    const { infraDir } = checkout();
    const appliedManifest = manifest("release-1", "1");
    cacheReleaseManifest(infraDir, appliedManifest, { ociDigest: `sha256:${"e".repeat(64)}` });
    const { revisionId } = await commitConfigurationGeneration({
      infraDir,
      services: pinned,
      input: input({ selectedRoots: ["api", "data-manager", "alpha"] }),
      release: appliedManifest,
      releaseOciDigest: `sha256:${"d".repeat(64)}`,
    });
    expect(readGenerationRelease(infraDir, revisionId)?.ociDigest).toBe("d".repeat(64));
  });

  it("writes cli-image and env.json into every generation", async () => {
    const { infraDir } = checkout();
    const envBytes = "DOMAIN=example.org\nPOSTGRES_PASSWORD=secret\n";
    writeFileSync(join(infraDir, ".env"), envBytes, { mode: 0o600 });
    const release = manifest("release-1", "1");
    const { revisionId } = await commit(infraDir, release);
    const generationDir = join(infraDir, CONFIGURATION_GENERATIONS, revisionId);
    expect(readFileSync(join(generationDir, GENERATION_CLI_IMAGE_FILE), "utf8")).toBe(
      `${release.images.cli}\n`,
    );
    expect(readGenerationCliImage(infraDir, revisionId)).toMatch(
      /^[a-z0-9./-]+\/cli@sha256:[a-f0-9]{64}$/,
    );
    expect(readGenerationEnvironmentRecord(infraDir, revisionId)).toEqual({
      version: 1,
      sha256: createHash("sha256").update(envBytes).digest("hex"),
      names: ["DOMAIN", "POSTGRES_PASSWORD"],
      backupRetentionDays: 30,
    });
    expect(readFileSync(join(generationDir, GENERATION_ENV_RECORD_FILE), "utf8")).not.toContain(
      "secret",
    );
  });

  it("writes local without a release and records a missing .env cleanly", async () => {
    const { infraDir } = checkout();
    const { revisionId } = await commit(infraDir, null);
    const generationDir = join(infraDir, CONFIGURATION_GENERATIONS, revisionId);
    expect(readFileSync(join(generationDir, GENERATION_CLI_IMAGE_FILE), "utf8")).toBe("local\n");
    expect(readGenerationCliImage(infraDir, revisionId)).toBe("local");
    expect(readGenerationEnvironmentRecord(infraDir, revisionId)).toEqual({
      version: 1,
      sha256: null,
      names: [],
      backupRetentionDays: 30,
    });
  });

  it("a second commit after a generation with cli-image and env.json passes the tree validation", async () => {
    const { infraDir } = checkout();
    const release = manifest("release-1", "1");
    await commit(infraDir, release);
    await expect(commit(infraDir, release)).resolves.toBeTruthy();
  });

  it("reports added, removed and modified variables since a generation and ignores unknown env.json fields", async () => {
    const { infraDir } = checkout();
    writeFileSync(join(infraDir, ".env"), "DOMAIN=example.org\nOLD_VAR=1\n", { mode: 0o600 });
    const release = manifest("release-1", "1");
    const { revisionId } = await commit(infraDir, release);
    expect(environmentDifference(infraDir, revisionId)).toEqual({
      changed: false,
      added: [],
      removed: [],
    });

    appendFileSync(join(infraDir, ".env"), "NEW_VAR=1\n");
    expect(environmentDifference(infraDir, revisionId)).toEqual({
      changed: true,
      added: ["NEW_VAR"],
      removed: [],
    });

    writeFileSync(join(infraDir, ".env"), "DOMAIN=other.example.org\nNEW_VAR=1\n", { mode: 0o600 });
    expect(environmentDifference(infraDir, revisionId)).toEqual({
      changed: true,
      added: ["NEW_VAR"],
      removed: ["OLD_VAR"],
    });

    const envRecordPath = join(
      infraDir,
      CONFIGURATION_GENERATIONS,
      revisionId,
      GENERATION_ENV_RECORD_FILE,
    );
    const existing = JSON.parse(readFileSync(envRecordPath, "utf8")) as Record<string, unknown>;
    chmodSync(envRecordPath, 0o600);
    writeFileSync(envRecordPath, `${JSON.stringify({ ...existing, laterField: true })}\n`, {
      mode: 0o400,
    });
    expect(readGenerationEnvironmentRecord(infraDir, revisionId)).toEqual({
      version: 1,
      sha256: existing.sha256,
      names: ["DOMAIN", "OLD_VAR"],
      backupRetentionDays: 30,
    });
  });

  describe("version-1 generation file fixtures", () => {
    // Frozen once released: a change here is a generation file format change.
    const fixture = (name: string) =>
      readFileSync(new URL(`../__fixtures__/${name}`, import.meta.url), "utf8");
    const fixtureEnvBytes = "DOMAIN=example.org\nPOSTGRES_PASSWORD=secret\n";
    const pinnedRecord = {
      version: 1,
      sha256: "8cb9e052cd66b6f1658b84251c3d9cb5a749bdd651343c097c675f3a4b0dc540",
      names: ["DOMAIN", "POSTGRES_PASSWORD"],
      backupRetentionDays: 30,
    };
    const replaceGenerationFile = (
      infraDir: string,
      revisionId: string,
      name: string,
      contents: string,
    ) => {
      const path = join(infraDir, CONFIGURATION_GENERATIONS, revisionId, name);
      chmodSync(path, 0o600);
      writeFileSync(path, contents);
      chmodSync(path, 0o400);
    };

    it("writes env.json byte for byte as the version-1 fixture", async () => {
      const { infraDir } = checkout();
      writeFileSync(join(infraDir, ".env"), fixtureEnvBytes, { mode: 0o600 });
      const { revisionId } = await commit(infraDir, manifest("release-1", "1"));
      expect(
        readFileSync(
          join(infraDir, CONFIGURATION_GENERATIONS, revisionId, GENERATION_ENV_RECORD_FILE),
          "utf8",
        ),
      ).toBe(fixture("generation-env-record-v1.json"));
    });

    it("reads the version-1 env.json fixtures and ignores an unknown field", async () => {
      const { infraDir } = checkout();
      const { revisionId } = await commit(infraDir, manifest("release-1", "1"));
      for (const name of [
        "generation-env-record-v1.json",
        "generation-env-record-v1-unknown-field.json",
      ]) {
        replaceGenerationFile(infraDir, revisionId, GENERATION_ENV_RECORD_FILE, fixture(name));
        expect(readGenerationEnvironmentRecord(infraDir, revisionId)).toEqual(pinnedRecord);
      }
    });

    it("refuses a malformed env.json as an unsafe generation file", async () => {
      const { infraDir } = checkout();
      const { revisionId } = await commit(infraDir, manifest("release-1", "1"));
      for (const contents of ['{"version":1,', "", '{"version":2,"sha256":null,"names":[]}\n']) {
        replaceGenerationFile(infraDir, revisionId, GENERATION_ENV_RECORD_FILE, contents);
        expect(() => readGenerationEnvironmentRecord(infraDir, revisionId)).toThrow(
          "Configuration generation is not owned by this user or has unsafe permissions",
        );
      }
    });

    it("writes and reads the version-1 release OCI digest file", async () => {
      const { infraDir } = checkout();
      const contents = fixture("generation-release-oci-digest-v1");
      const digest = "ab".repeat(32);
      expect(contents).toBe(`sha256:${digest}\n`);
      const { revisionId } = await commitConfigurationGeneration({
        infraDir,
        services: pinned,
        input: input({ selectedRoots: ["api", "data-manager", "alpha"] }),
        release: manifest("release-1", "1"),
        releaseOciDigest: `sha256:${digest}`,
      });
      const name = "release-oci-digest";
      const file = join(infraDir, CONFIGURATION_GENERATIONS, revisionId, name);
      expect(readFileSync(file, "utf8")).toBe(contents);
      replaceGenerationFile(infraDir, revisionId, name, contents);
      expect(readGenerationRelease(infraDir, revisionId)?.ociDigest).toBe(digest);
    });

    it("reads the version-1 cli-image fixtures", async () => {
      const { infraDir } = checkout();
      const { revisionId } = await commit(infraDir, manifest("release-1", "1"));
      const pinnedValues = {
        "generation-cli-image-v1-digest": `ghcr.io/openmapx/cli@sha256:${"a1".repeat(32)}`,
        "generation-cli-image-v1-local": "local",
      };
      for (const [name, value] of Object.entries(pinnedValues)) {
        expect(fixture(name)).toBe(`${value}\n`);
        replaceGenerationFile(infraDir, revisionId, GENERATION_CLI_IMAGE_FILE, fixture(name));
        expect(readGenerationCliImage(infraDir, revisionId)).toBe(value);
      }
    });

    it("pins the cli-image grammar to one reference and one trailing newline", async () => {
      const { infraDir } = checkout();
      const { revisionId } = await commit(infraDir, manifest("release-1", "1"));
      const digest = `ghcr.io/openmapx/cli@sha256:${"a1".repeat(32)}`;
      for (const contents of [
        "local",
        digest,
        "local\n\n",
        "local\r\n",
        " local\n",
        "LOCAL\n",
        "ghcr.io/openmapx/cli:v1.4.0\n",
        `${digest.slice(0, -1)}\n`,
        `${digest}\nlocal\n`,
      ]) {
        replaceGenerationFile(infraDir, revisionId, GENERATION_CLI_IMAGE_FILE, contents);
        expect(() => readGenerationCliImage(infraDir, revisionId)).toThrow(
          "Configuration generation is not owned by this user or has unsafe permissions",
        );
      }
    });
  });
});

describe("generations an open update names", () => {
  const updateId = "0b7f8a1e-2d4c-4b6a-9e3f-1a2b3c4d5e6f";
  const attemptId = "1c8e9b2f-3e5d-4c7b-8f4a-2b3c4d5e6f70";
  const helperFixture = (name: string) =>
    JSON.parse(
      readFileSync(
        new URL(`../../ops/__fixtures__/release-helper-v1/${name}`, import.meta.url),
        "utf8",
      ),
    );

  /** Commits without container ownership, so only retention evidence keeps old generations. */
  const commitUnowned = (infraDir: string) =>
    commitConfigurationGeneration({
      infraDir,
      services,
      input: input(),
      ownedServiceGenerations: [],
      observedServiceContainerIds: [],
    });

  function writeOpenUpdate(infraDir: string, fromRevisionId: string, committedRevisionId: string) {
    const directory = releaseUpdateDirectory(infraDir, updateId);
    const update = helperFixture("update.json");
    writeReleaseRecordAtomically(join(directory, "update.json"), {
      ...update,
      updateId,
      from: { ...update.from, revisionId: fromRevisionId },
    });
    writeReleaseRecordAtomically(join(directory, "attempt-1.json"), {
      ...helperFixture("attempt-apply.json"),
      updateId,
      attemptId,
    });
    writeReleaseRecordAtomically(join(directory, "progress.json"), {
      ...helperFixture("progress-committed.json"),
      updateId,
      attemptId,
      outcome: "partial",
      committedRevisionId,
    });
  }

  const exists = (infraDir: string, revisionId: string) =>
    existsSync(join(infraDir, CONFIGURATION_GENERATIONS, revisionId));

  it("never prunes the generations an open update names", async () => {
    const { infraDir } = checkout();
    const first = await commitUnowned(infraDir);
    const second = await commitUnowned(infraDir);
    const third = await commitUnowned(infraDir);
    writeOpenUpdate(infraDir, first.revisionId, second.revisionId);
    for (let index = 0; index < 15; index += 1) await commitUnowned(infraDir);
    expect(exists(infraDir, first.revisionId)).toBe(true);
    expect(exists(infraDir, second.revisionId)).toBe(true);
    expect(exists(infraDir, third.revisionId)).toBe(false);
  });

  it("prunes nothing while an update's record cannot be read", async () => {
    const { infraDir } = checkout();
    const first = await commitUnowned(infraDir);
    const second = await commitUnowned(infraDir);
    writeOpenUpdate(infraDir, first.revisionId, second.revisionId);
    const other = releaseUpdateDirectory(infraDir, "9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a");
    writeReleaseRecordAtomically(join(other, "update.json"), helperFixture("update.json"));
    writeFileSync(join(other, "update.json"), "{", { mode: 0o600 });
    const committed = [first.revisionId, second.revisionId];
    for (let index = 0; index < 16; index += 1)
      committed.push((await commitUnowned(infraDir)).revisionId);
    expect(committed.filter((revisionId) => !exists(infraDir, revisionId))).toEqual([]);
  }, 30_000);

  it("prunes as before when the update is closed or absent", async () => {
    for (const record of ["closed", "absent"] as const) {
      const { infraDir } = checkout();
      const first = await commitUnowned(infraDir);
      const second = await commitUnowned(infraDir);
      if (record !== "absent") writeOpenUpdate(infraDir, first.revisionId, second.revisionId);
      const directory = releaseUpdateDirectory(infraDir, updateId);
      if (record === "closed")
        writeReleaseRecordAtomically(join(directory, "progress.json"), {
          ...helperFixture("progress-committed.json"),
          updateId,
          attemptId,
          committedRevisionId: second.revisionId,
        });
      for (let index = 0; index < 16; index += 1) await commitUnowned(infraDir);
      expect(exists(infraDir, first.revisionId)).toBe(false);
      expect(exists(infraDir, second.revisionId)).toBe(false);
    }
  }, 30_000);

  it("keeps the generations of an update whose open state cannot be read", async () => {
    for (const unreadable of ["attempt-1.json", "progress.json"] as const) {
      const { infraDir } = checkout();
      const first = await commitUnowned(infraDir);
      const second = await commitUnowned(infraDir);
      writeOpenUpdate(infraDir, first.revisionId, second.revisionId);
      writeFileSync(join(releaseUpdateDirectory(infraDir, updateId), unreadable), "{", {
        mode: 0o600,
      });
      for (let index = 0; index < 16; index += 1) await commitUnowned(infraDir);
      expect(exists(infraDir, first.revisionId)).toBe(true);
      // The committed generation is named only by a readable progress file.
      expect(exists(infraDir, second.revisionId)).toBe(unreadable === "attempt-1.json");
    }
  }, 30_000);
});
