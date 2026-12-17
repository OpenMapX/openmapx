import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readErasureJournal } from "@openmapx/core/erasure-journal";
import { services as coreServices } from "@openmapx/core/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import { renderComposeForRepo, rotateRedisPasswordForRepo } from "../src/commands/compose";
import { runsInAgent } from "../src/lib/agent-integrations";
import { loadInfraEnv } from "../src/lib/infra-env";
import { rotatePlatformSecretFile } from "../src/lib/platform-secret-files";
import { selectedReleaseServiceFiles } from "../src/lib/release-service-files";
import { releaseWith } from "./helpers/release-helper-instance";

// Docker answers what containers mount; here, none does.
vi.mock("../src/lib/container-mounts", () => ({
  containerBindMounts: vi.fn(async () => []),
}));
// The selected release's files come from its image; by default none is selected.
vi.mock("../src/lib/release-service-files", () => ({
  selectedReleaseServiceFiles: vi.fn(async () => "none"),
}));
// A starting render pulls what the host lacks; here the pull reports one image.
vi.mock("../src/lib/docker", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/docker")>()),
  pulledImageIds: vi.fn(async (references: Record<string, string>) =>
    Object.fromEntries(Object.keys(references).map((id) => [id, `sha256:${"f".repeat(64)}`])),
  ),
}));
// The host CLI by default; a test switches to the operations agent's fixed CLI.
vi.mock("../src/lib/agent-integrations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/agent-integrations")>()),
  runsInAgent: vi.fn(() => false),
}));

/** A file's permission bits, read through a descriptor rather than a second lookup by path. */
function permissions(path: string): number {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return fstatSync(descriptor).mode & 0o777;
  } finally {
    closeSync(descriptor);
  }
}

const REPO_ROOT = join(import.meta.dirname, "..", "..", "..");

/** The `NAME: <dollar>{NAME:-fallback}` line Compose rendering produces. */
function composeDefault(name: string, fallback: string): string {
  return `${name}: \${${name}:-${fallback}}`;
}

function renderedService(
  yaml: string,
  id: string,
): {
  environment?: Record<string, unknown>;
  volumes?: string[];
} {
  const services = parseYaml(yaml).services;
  if (!services[id]) throw new Error(`Missing rendered service ${id}`);
  return services[id];
}

let tmp: string;

/** A file of the applied generation, through the current pointer. */
function currentGenerationFile(...names: string[]): string {
  return join(tmp, "infra", "docker", coreServices.CURRENT_CONFIGURATION, ...names);
}

/** The applied generation's compose file. */
function generatedCompose(): string {
  return currentGenerationFile("docker-compose.generated.yml");
}
let originalPostgresPassword: string | undefined;
let originalBetterAuthSecret: string | undefined;

function writeManifest(slug: string, body: Record<string, unknown>) {
  const dir = join(tmp, "services", slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "service.json"), JSON.stringify(body), "utf-8");
}

const baseManifest = {
  name: "Test",
  version: "1.0.0",
  quality: "built-in",
  container: { image: "t/x", tag: "latest", expose: [80] },
};

beforeEach(() => {
  originalPostgresPassword = process.env.POSTGRES_PASSWORD;
  originalBetterAuthSecret = process.env.BETTER_AUTH_SECRET;
  process.env.POSTGRES_PASSWORD = "x".repeat(24);
  process.env.BETTER_AUTH_SECRET = "a".repeat(32);
  delete process.env.OPENMAPX_ENABLED_SERVICES;
  tmp = mkdtempSync(join(tmpdir(), "openmapx-cli-render-"));
  writeFileSync(join(tmp, "pnpm-workspace.yaml"), "packages: []\n");
  mkdirSync(join(tmp, "infra", "docker"), { recursive: true });
});

afterEach(() => {
  if (originalPostgresPassword === undefined) delete process.env.POSTGRES_PASSWORD;
  else process.env.POSTGRES_PASSWORD = originalPostgresPassword;
  if (originalBetterAuthSecret === undefined) delete process.env.BETTER_AUTH_SECRET;
  else process.env.BETTER_AUTH_SECRET = originalBetterAuthSecret;
  rmSync(tmp, { recursive: true, force: true });
});

describe("renderComposeForRepo", () => {
  it("names the selected manifest image when the launcher embeds another release", async () => {
    writeManifest("alpha", { ...baseManifest, id: "alpha" });
    const release = releaseWith();
    const ociDigest = `sha256:${"5".repeat(64)}`;
    coreServices.cacheReleaseManifest(join(tmp, "infra/docker"), release, { ociDigest });
    vi.stubEnv("OPENMAPX_LAUNCHER_VERSION", "1");
    vi.stubEnv("OPENMAPX_LAUNCHER_IMAGE", `ghcr.io/openmapx/ops-agent@sha256:${"9".repeat(64)}`);
    try {
      await expect(
        renderComposeForRepo({ rootDir: tmp, domain: "example.com", services: ["alpha"], release }),
      ).rejects.toThrow(`openmapx --release ${ociDigest} compose release`);
      expect(existsSync(generatedCompose())).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("retries with the applied pin when the channel has advanced and the cache is absent", async () => {
    writeManifest("alpha", { ...baseManifest, id: "alpha" });
    const release = releaseWith();
    const opts = { rootDir: tmp, domain: "example.com", services: ["alpha"] };
    await renderComposeForRepo({ ...opts, release });
    vi.stubEnv("OPENMAPX_RELEASE", "v1.0.3");
    vi.stubEnv("OPENMAPX_LAUNCHER_VERSION", "1");
    vi.stubEnv("OPENMAPX_LAUNCHER_IMAGE", `ghcr.io/openmapx/ops-agent@sha256:${"9".repeat(64)}`);
    try {
      await expect(renderComposeForRepo(opts)).rejects.toThrow("without --release");
      vi.stubEnv("OPENMAPX_LAUNCHER_IMAGE", release.images["ops-agent"]);
      await renderComposeForRepo(opts);
      expect(coreServices.readAppliedRelease(join(tmp, "infra/docker"))?.manifest).toEqual(release);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("requires a release before the first launcher render", async () => {
    writeManifest("alpha", { ...baseManifest, id: "alpha" });
    vi.stubEnv("OPENMAPX_LAUNCHER_VERSION", "1");
    try {
      await expect(
        renderComposeForRepo({ rootDir: tmp, domain: "example.com", services: ["alpha"] }),
      ).rejects.toThrow("openmapx compose release");
      expect(existsSync(generatedCompose())).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rejects an unsafe deployment password before creating render output", async () => {
    writeManifest("alpha", { ...baseManifest, id: "alpha" });
    process.env.POSTGRES_PASSWORD = "change-me";

    await expect(
      renderComposeForRepo({ rootDir: tmp, domain: "example.com", services: ["alpha"] }),
    ).rejects.toThrow(/known-placeholder/);
    expect(existsSync(generatedCompose())).toBe(false);
    expect(existsSync(join(tmp, "infra", "docker", "secrets"))).toBe(false);
  });

  it.each(["BETTER_AUTH_SECRET"] as const)(
    "rejects an unsafe %s before creating render output",
    async (name) => {
      writeManifest("alpha", { ...baseManifest, id: "alpha" });
      process.env[name] = "short";

      await expect(
        renderComposeForRepo({ rootDir: tmp, domain: "example.com", services: ["alpha"] }),
      ).rejects.toThrow(new RegExp(`${name}.*too-short`));
      expect(existsSync(generatedCompose())).toBe(false);
      expect(existsSync(join(tmp, "infra", "docker", "secrets"))).toBe(false);
    },
  );

  it("refuses to render while a restore-instance run is open, before writing anything", async () => {
    writeManifest("alpha", { ...baseManifest, id: "alpha" });
    const infraDir = join(tmp, "infra", "docker");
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
    coreServices.writeRestoreInstanceState(infraDir, open);
    const render = (extra: { restoreInstanceRunId?: string } = {}) =>
      renderComposeForRepo({ rootDir: tmp, domain: "example.com", services: ["alpha"], ...extra });

    await expect(render()).rejects.toThrow(coreServices.restoreInProgressMessage("b1"));
    await expect(render({ restoreInstanceRunId: "r2" })).rejects.toThrow(
      coreServices.restoreInProgressMessage("b1"),
    );
    // The run's kit files and keys must not appear beside it.
    expect(readdirSync(infraDir).sort()).toEqual(["state"]);
    expect(readdirSync(join(infraDir, "state"))).toEqual(["restore-instance.json"]);

    // The run that wrote the file renders.
    await render({ restoreInstanceRunId: "r1" });
    expect(existsSync(generatedCompose())).toBe(true);

    coreServices.writeRestoreInstanceState(infraDir, {
      ...open,
      completedAt: "2026-12-02T10:00:00.000Z",
    });
    await render();
  });

  it("refuses a deployment .env that is not the operator's own, and loads none of it", async () => {
    writeManifest("alpha", { id: "alpha", ...baseManifest });
    const env = join(tmp, "infra", "docker", ".env");
    writeFileSync(env, "OPENMAPX_TEST_PLANTED=planted\n", { mode: 0o600 });
    chmodSync(env, 0o664);
    delete process.env.OPENMAPX_TEST_PLANTED;
    loadInfraEnv(tmp);
    expect(process.env.OPENMAPX_TEST_PLANTED).toBeUndefined();
    await expect(
      renderComposeForRepo({ rootDir: tmp, domain: "example.com", services: ["alpha"] }),
    ).rejects.toThrow("no group or other write");
    expect(existsSync(generatedCompose())).toBe(false);
    expect(permissions(env)).toBe(0o664);

    chmodSync(env, 0o600);
    loadInfraEnv(tmp);
    expect(process.env.OPENMAPX_TEST_PLANTED).toBe("planted");
    delete process.env.OPENMAPX_TEST_PLANTED;
    await renderComposeForRepo({ rootDir: tmp, domain: "example.com", services: ["alpha"] });
    expect(existsSync(generatedCompose())).toBe(true);
  });

  it("writes the deployment's user from the checkout's owner, and runs only as that user", async () => {
    writeManifest("alpha", { id: "alpha", ...baseManifest });
    const env = join(tmp, "infra", "docker", ".env");
    writeFileSync(env, "DOMAIN=example.com\n", { mode: 0o600 });
    const owner = statSync(tmp);
    await renderComposeForRepo({ rootDir: tmp, domain: "example.com", services: ["alpha"] });
    expect(statSync(join(tmp, "infra/docker/catalog-pins")).mode & 0o777).toBe(0o700);
    expect(statSync(join(tmp, "infra/docker/data/api-runtime")).mode & 0o777).toBe(0o700);
    expect(readFileSync(env, "utf8")).toContain(`\nUID=${owner.uid}\nGID=${owner.gid}\n`);
    expect(permissions(env)).toBe(0o600);

    // .env names another user than this process: nothing is rendered.
    writeFileSync(env, `UID=${owner.uid + 1}\nGID=${owner.gid}\n`, { mode: 0o600 });
    const before = coreServices.currentConfigurationGeneration(join(tmp, "infra", "docker"));
    await expect(
      renderComposeForRepo({ rootDir: tmp, domain: "example.com", services: ["alpha"] }),
    ).rejects.toThrow(/but the deployment's user .* is/);
    expect(coreServices.currentConfigurationGeneration(join(tmp, "infra", "docker"))).toBe(before);
  });

  it("mounts the operations agent as its manifest declares, from the first render, on the host and in the agent", async () => {
    const manifest = JSON.parse(
      readFileSync(join(REPO_ROOT, "services/ops-agent/service.json"), "utf8"),
    ) as { bindMounts: { source: string; target: string }[] };
    writeManifest("ops-agent", manifest);
    const hostDir = (path: string) => path.startsWith("${OPENMAPX_HOST_DIR");
    const declared = manifest.bindMounts
      .filter((mount) => hostDir(mount.source))
      .map((mount) => `${mount.source}:${mount.target}`);
    expect(declared.length).toBeGreaterThan(0);
    const agentVolumes = (): string[] =>
      parseYaml(readFileSync(generatedCompose(), "utf8")).services["ops-agent"].volumes;
    const atHostDir = () => agentVolumes().filter((volume) => hostDir(volume));
    const render = () =>
      renderComposeForRepo({ rootDir: tmp, domain: "example.com", services: ["ops-agent"] });
    // log.warn writes to stderr.
    const warnings = vi.spyOn(console, "error").mockImplementation(() => {});

    await render();
    expect(atHostDir().map((volume) => volume.replace(/:(ro|rw)$/, ""))).toEqual(declared);
    // Nothing mounts the whole checkout.
    expect(
      agentVolumes().filter((volume) => /^\$\{OPENMAPX_HOST_DIR[^}]*\}:/.test(volume)),
    ).toEqual([]);
    expect(warnings.mock.calls.flat().join("\n")).not.toContain("checkout mounted");

    vi.mocked(runsInAgent).mockReturnValue(true);
    try {
      const host = agentVolumes();
      await render();
      expect(agentVolumes()).toEqual(host);
    } finally {
      vi.mocked(runsInAgent).mockReturnValue(false);
    }
  });

  it("in the operations agent's fixed CLI only reads the deployment's user, and refuses without it", async () => {
    writeManifest("alpha", { id: "alpha", ...baseManifest });
    const infraDir = join(tmp, "infra", "docker");
    const env = join(infraDir, ".env");
    const owner = statSync(tmp);
    // Read through one descriptor rather than a second lookup by path.
    const state = () => {
      const descriptor = openSync(env, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stats = fstatSync(descriptor, { bigint: true });
        return {
          bytes: readFileSync(descriptor, "utf8"),
          ino: stats.ino,
          mtimeNs: stats.mtimeNs,
        };
      } finally {
        closeSync(descriptor);
      }
    };
    // An old mtime, so a write in the same instant would still show.
    const written = (contents: string) => {
      writeFileSync(env, contents, { mode: 0o600 });
      utimesSync(env, new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"));
      return state();
    };
    vi.mocked(runsInAgent).mockReturnValue(true);
    try {
      for (const [contents, missing] of [
        ["DOMAIN=example.com\n", "UID or GID"],
        [`DOMAIN=example.com\nUID=${owner.uid}\n`, "GID"],
      ] as const) {
        const before = written(contents);
        await expect(
          renderComposeForRepo({ rootDir: tmp, domain: "example.com", services: ["alpha"] }),
        ).rejects.toThrow(
          `infra/docker/.env sets no ${missing}, and the operations agent does not write .env: run \`openmapx compose render\` on the host, as the instance directory's owner, which writes UID and GID from that owner.`,
        );
        expect(state()).toEqual(before);
        expect(coreServices.currentConfigurationGeneration(infraDir)).toBeNull();
      }

      const present = written(`DOMAIN=example.com\nUID=${owner.uid}\nGID=${owner.gid}\n`);
      await renderComposeForRepo({ rootDir: tmp, domain: "example.com", services: ["alpha"] });
      expect(coreServices.currentConfigurationGeneration(infraDir)).not.toBeNull();
      expect(state()).toEqual(present);
    } finally {
      vi.mocked(runsInAgent).mockReturnValue(false);
    }
  });

  it("writes docker-compose.generated.yml from explicitly selected manifests", async () => {
    writeManifest("alpha", { ...baseManifest, id: "alpha" });
    writeManifest("beta", { ...baseManifest, id: "beta" });

    const result = await renderComposeForRepo({
      rootDir: tmp,
      domain: "example.com",
      services: ["alpha,beta"],
    });
    expect(result.servicesRendered).toBe(2);
    expect(result.enabledServiceIds).toEqual(["alpha", "beta"]);

    const composePath = generatedCompose();
    const yaml = readFileSync(composePath, "utf-8");
    expect(yaml).toContain("services:");
    expect(yaml).toContain("alpha:");
    expect(yaml).toContain("beta:");
    const backups = lstatSync(join(tmp, "infra", "docker", "backups"));
    expect(backups.isDirectory()).toBe(true);
    expect(backups.mode & 0o777).toBe(0o700);
  });

  it("leaves out the excluded services, also when the selection names them", async () => {
    writeManifest("alpha", { ...baseManifest, id: "alpha" });
    writeManifest("store", { ...baseManifest, id: "store" });
    writeManifest("store-api", {
      ...baseManifest,
      id: "store-api",
      container: { ...baseManifest.container, dependsOn: [{ service: "store" }] },
    });

    const result = await renderComposeForRepo({
      rootDir: tmp,
      domain: "example.com",
      services: ["alpha,store-api"],
      excludeServiceIds: ["store", "store-api"],
    });
    expect(result.enabledServiceIds).toEqual(["alpha"]);
    const yaml = readFileSync(generatedCompose(), "utf-8");
    expect(yaml).not.toContain("store:");
    expect(yaml).not.toContain("store-api:");

    const full = await renderComposeForRepo({
      rootDir: tmp,
      domain: "example.com",
      services: ["alpha,store-api"],
    });
    expect(full.enabledServiceIds).toEqual(["alpha", "store", "store-api"]);
  });

  it("renders with a given platform configuration on a host without a generation", async () => {
    writeManifest("alpha", {
      ...baseManifest,
      id: "alpha",
      container: {
        ...baseManifest.container,
        environment: { PUBLIC_ORIGIN: "https://${DOMAIN:-localhost}" },
      },
    });
    const platform = {
      version: 1 as const,
      domain: { source: "database" as const, value: "restored.example.test" },
    };

    await renderComposeForRepo({ rootDir: tmp, services: ["alpha"], platform });
    expect(readFileSync(generatedCompose(), "utf8")).toContain(
      "PUBLIC_ORIGIN: https://restored.example.test",
    );
    expect(coreServices.readAppliedPlatformConfiguration(join(tmp, "infra/docker"))).toEqual(
      platform,
    );
    // A later render keeps it through the generation.
    await renderComposeForRepo({ rootDir: tmp, services: ["alpha"] });
    expect(readFileSync(generatedCompose(), "utf8")).toContain(
      "PUBLIC_ORIGIN: https://restored.example.test",
    );
  });

  it("renders a required generated secret from a given configuration on a host without a generation", async () => {
    writeManifest("ingest", {
      ...baseManifest,
      id: "ingest",
      configSchema: {
        type: "object",
        required: ["SECRETS_KEY"],
        properties: {
          MODE: { type: "string", default: "standard" },
          SECRETS_KEY: { type: "string", "x-openmapx-secret": true },
        },
      },
    });
    await expect(renderComposeForRepo({ rootDir: tmp, services: ["ingest"] })).rejects.toThrow(
      "Required service settings have no value: ingest (SECRETS_KEY)",
    );

    await renderComposeForRepo({
      rootDir: tmp,
      services: ["ingest"],
      configuration: {
        serviceConfigs: [{ serviceId: "ingest", values: { MODE: "saved" } }],
        serviceSecrets: [{ serviceId: "ingest", values: { SECRETS_KEY: "generated-value" } }],
      },
    });
    const secret = currentGenerationFile(".generated-secrets", "ingest", "SECRETS_KEY");
    expect(readFileSync(secret, "utf8")).toBe("generated-value");
    expect(permissions(secret)).toBe(0o444);
    const yaml = readFileSync(generatedCompose(), "utf8");
    expect(yaml).toContain("MODE: saved");
    expect(yaml).not.toContain("generated-value");
    // A later render keeps them through the generation.
    await renderComposeForRepo({ rootDir: tmp, services: ["ingest"] });
    expect(
      readFileSync(currentGenerationFile(".generated-secrets", "ingest", "SECRETS_KEY"), "utf8"),
    ).toBe("generated-value");
  });

  it("records the pulled images in the first generation of a starting render", async () => {
    writeManifest("alpha", { ...baseManifest, id: "alpha" });

    const result = await renderComposeForRepo({
      rootDir: tmp,
      domain: "example.com",
      services: ["alpha"],
      pullMissingImages: true,
    });
    expect(
      coreServices.readGenerationImageIds(join(tmp, "infra", "docker"), result.revisionId),
    ).toEqual({ alpha: `sha256:${"f".repeat(64)}` });
  });

  it("binds the initialized erasure journal to the generated journal key", async () => {
    writeManifest("alpha", { ...baseManifest, id: "alpha" });

    await renderComposeForRepo({ rootDir: tmp, domain: "example.com", services: ["alpha"] });

    const dockerDir = join(tmp, "infra", "docker");
    const key = Buffer.from(
      readFileSync(join(dockerDir, "secrets", "erasure-journal-key"), "utf8"),
      "base64url",
    );
    expect(() =>
      readErasureJournal(join(dockerDir, "data", "erasure", "journal.jsonl"), key),
    ).not.toThrow();
  });

  it("defaults to the small core service selection", async () => {
    writeManifest("api", {
      ...baseManifest,
      id: "api",
      container: {
        ...baseManifest.container,
        expose: [3001],
        dependsOn: [{ service: "postgis", condition: "service_healthy" }],
      },
      exposure: { proxy: { enabled: true, pathPrefix: "/api" } },
    });
    writeManifest("postgis", { ...baseManifest, id: "postgis" });
    writeManifest("redis", { ...baseManifest, id: "redis" });
    writeManifest("traefik", { ...baseManifest, id: "traefik" });
    // Traefik's static file goes into the generation; render refuses without it.
    mkdirSync(join(tmp, "services", "traefik", "config"), { recursive: true });
    writeFileSync(join(tmp, "services", "traefik", "config", "traefik.yml"), "log: {}\n");
    writeManifest("valhalla", { ...baseManifest, id: "valhalla" });

    const result = await renderComposeForRepo({ rootDir: tmp, domain: "example.com" });

    expect(result.enabledServiceIds).toEqual(["api", "postgis", "redis", "traefik"]);
    const yaml = readFileSync(generatedCompose(), "utf-8");
    expect(yaml).toMatch(/^ {2}api:$/m);
    expect(yaml).toContain("postgis:");
    expect(yaml).toContain("redis:");
    expect(yaml).toContain("traefik:");
    expect(yaml).not.toContain("valhalla:");
    expect(yaml).toContain("OPENMAPX_APPLIED_SERVICES: api,postgis,redis,traefik");
  });

  it("renders the real API's OSM contribution controls with both flags off", async () => {
    // Rendered from the checked-in manifest, not a fixture: this is the guard
    // that a shipped deployment defaults to contributions disabled.
    const manifest = JSON.parse(
      readFileSync(join(REPO_ROOT, "services", "api", "service.json"), "utf-8"),
    ) as { container: { environment: Record<string, string> } };
    writeManifest("api", manifest as unknown as Record<string, unknown>);

    await renderComposeForRepo({ rootDir: tmp, domain: "example.com", services: ["api"] });
    const yaml = readFileSync(generatedCompose(), "utf-8");

    expect(yaml).toContain(composeDefault("OSM_CONTRIBUTIONS_ENABLED", "false"));
    expect(yaml).toContain(composeDefault("OSM_DIRECT_EDITING_ENABLED", "false"));
    expect(yaml).toContain(composeDefault("OSM_API_URL", "https://api.openstreetmap.org"));
    expect(yaml).toContain(composeDefault("OSM_WEB_URL", "https://www.openstreetmap.org"));
    for (const limiter of ["READ", "PREVIEW", "PUBLISH", "NOTE"]) {
      expect(yaml).toContain(`RATE_LIMIT_OSM_CONTRIBUTION_${limiter}_MAX:`);
      expect(yaml).toContain(`RATE_LIMIT_OSM_CONTRIBUTION_${limiter}_WINDOW_MS:`);
    }
  });

  it("writes hardlink plan to a sidecar file", async () => {
    writeManifest("data", {
      ...baseManifest,
      id: "data",
      provides: ["osm-data"],
      produces: [{ type: "osm-data", sourceDir: "data/osm" }],
    });
    writeManifest("valhalla", {
      ...baseManifest,
      id: "valhalla",
      consumes: [{ type: "osm-data", mountAt: "/custom_files", required: true }],
    });

    await renderComposeForRepo({ rootDir: tmp, domain: "example.com", services: ["valhalla"] });
    const planPath = currentGenerationFile("docker-compose.generated.hardlinks.json");
    const plan = JSON.parse(readFileSync(planPath, "utf-8"));
    expect(plan).toEqual([
      {
        source: "data/osm",
        target: "data/valhalla/osm-data",
        consumerService: "valhalla",
        dataType: "osm-data",
      },
    ]);
  });

  it("bootstraps stable Redis auth files while keeping the raw password out of Compose", async () => {
    const secretDir = join(tmp, "infra", "docker", "secrets");

    for (const id of ["redis", "api"]) {
      const manifest = JSON.parse(
        readFileSync(join(REPO_ROOT, "services", id, "service.json"), "utf8"),
      ) as Record<string, unknown> & { bindMounts?: Array<{ source: string }> };
      manifest.bindMounts = (manifest.bindMounts ?? []).filter((mount) =>
        mount.source.includes("redis-"),
      );
      writeManifest(id, manifest);
    }

    await renderComposeForRepo({
      rootDir: tmp,
      domain: "example.com",
      services: ["redis,api"],
    });
    const composePath = generatedCompose();
    const firstYaml = readFileSync(composePath, "utf8");
    const passwordPath = join(secretDir, "redis-password");
    const firstPassword = readFileSync(passwordPath, "utf8");
    const acl = readFileSync(join(secretDir, "redis-acl.conf"), "utf8");

    expect(firstPassword).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(acl).toBe(
      `user default on #${createHash("sha256").update(firstPassword).digest("hex")} ~* &* +@all\n`,
    );
    expect(firstYaml).not.toContain(firstPassword);
    expect(firstYaml).not.toMatch(/redis:\/\/:.+@/);
    expect(firstYaml).toContain("REDIS_PASSWORD_FILE: /run/secrets/redis-password");
    expect(firstYaml).toContain("--aclfile");
    expect(firstYaml).toContain("/etc/valkey/users.acl");
    expect(firstYaml).toContain(
      'REDISCLI_AUTH="$(cat /run/secrets/redis-password)" exec redis-cli ping',
    );
    expect(firstYaml.match(/redis-password:\/run\/secrets\/redis-password:ro/g)).toHaveLength(2);

    await renderComposeForRepo({
      rootDir: tmp,
      domain: "example.com",
      services: ["redis,api"],
    });
    expect(readFileSync(passwordPath, "utf8")).toBe(firstPassword);
    expect(readFileSync(composePath, "utf8")).not.toContain(firstPassword);
  });

  it("bootstraps stable distinct ops-agent caller tokens without rendering their bytes", async () => {
    for (const id of ["api", "data-manager", "ops-agent", "motis", "postgis", "redis"]) {
      const manifest = JSON.parse(
        readFileSync(join(REPO_ROOT, "services", id, "service.json"), "utf8"),
      ) as Record<string, unknown>;
      writeManifest(id, manifest);
    }

    await renderComposeForRepo({
      rootDir: tmp,
      domain: "example.com",
      services: ["api,data-manager,ops-agent"],
    });
    const secretDir = join(tmp, "infra", "docker", "secrets");
    const composePath = generatedCompose();
    const apiToken = readFileSync(join(secretDir, "ops-agent-api-token"), "utf8");
    const dataManagerToken = readFileSync(join(secretDir, "ops-agent-data-manager-token"), "utf8");
    const firstYaml = readFileSync(composePath, "utf8");

    expect(apiToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(dataManagerToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(apiToken).not.toBe(dataManagerToken);
    expect(firstYaml).not.toContain(apiToken);
    expect(firstYaml).not.toContain(dataManagerToken);
    expect(firstYaml).not.toContain("traefik.http.routers.openmapx-ops-agent");
    expect(firstYaml).not.toContain("ops-agent.example.com");
    expect(firstYaml.split("ops-agent-api-token:/run/secrets/ops-agent-api-token:ro")).toHaveLength(
      3,
    );
    expect(
      firstYaml.split("ops-agent-data-manager-token:/run/secrets/ops-agent-data-manager-token:ro"),
    ).toHaveLength(2);

    await renderComposeForRepo({
      rootDir: tmp,
      domain: "example.com",
      services: ["api,data-manager,ops-agent"],
    });
    expect(readFileSync(join(secretDir, "ops-agent-api-token"), "utf8")).toBe(apiToken);
    expect(readFileSync(join(secretDir, "ops-agent-data-manager-token"), "utf8")).toBe(
      dataManagerToken,
    );
  });

  it("bootstraps the offline principal key into the API only without rendering its bytes", async () => {
    for (const id of ["api", "data-manager", "ops-agent", "motis", "postgis", "redis"]) {
      const manifest = JSON.parse(
        readFileSync(join(REPO_ROOT, "services", id, "service.json"), "utf8"),
      ) as Record<string, unknown>;
      writeManifest(id, manifest);
    }

    await renderComposeForRepo({
      rootDir: tmp,
      domain: "example.com",
      services: ["api,data-manager"],
    });
    const secretPath = join(tmp, "infra", "docker", "secrets", "offline-package-principal-key");
    const key = readFileSync(secretPath, "utf8");
    const yaml = readFileSync(generatedCompose(), "utf8");

    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(yaml).not.toContain(key);
    expect(
      yaml.match(/offline-package-principal-key:\/run\/secrets\/offline-package-principal-key:ro/g),
    ).toHaveLength(1);
    const api = renderedService(yaml, "api");
    expect(api.environment?.OFFLINE_PACKAGE_PRINCIPAL_KEY_FILE).toBe(
      "/run/secrets/offline-package-principal-key",
    );
    expect(
      api.volumes?.some((mount) =>
        mount.endsWith(
          "offline-package-principal-key:/run/secrets/offline-package-principal-key:ro",
        ),
      ),
    ).toBe(true);
    const dataManager = JSON.stringify(renderedService(yaml, "data-manager"));
    expect(dataManager).not.toContain("OFFLINE_PACKAGE_PRINCIPAL_KEY");
    expect(dataManager).not.toContain("offline-package-principal-key");

    await renderComposeForRepo({
      rootDir: tmp,
      domain: "example.com",
      services: ["api,data-manager"],
    });
    expect(readFileSync(secretPath, "utf8")).toBe(key);
  });

  it("writes the instance id once beside the key files and keeps it across renders", async () => {
    for (const id of ["api", "data-manager", "ops-agent", "motis", "postgis", "redis"]) {
      const manifest = JSON.parse(
        readFileSync(join(REPO_ROOT, "services", id, "service.json"), "utf8"),
      ) as Record<string, unknown>;
      writeManifest(id, manifest);
    }
    const idPath = join(tmp, "infra", "docker", "state", "instance-id");
    expect(() => readFileSync(idPath)).toThrow(/ENOENT/);
    const render = () =>
      renderComposeForRepo({ rootDir: tmp, domain: "example.com", services: ["api,data-manager"] });

    await render();
    const id = readFileSync(idPath, "utf8");
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\n$/);
    expect(statSync(idPath).mode & 0o777).toBe(0o644);
    await render();
    expect(readFileSync(idPath, "utf8")).toBe(id);
  });

  it("generates the API's secrets key once and mounts it into the API only", async () => {
    for (const id of ["api", "data-manager", "ops-agent", "motis", "postgis", "redis"]) {
      const manifest = JSON.parse(
        readFileSync(join(REPO_ROOT, "services", id, "service.json"), "utf8"),
      ) as Record<string, unknown>;
      writeManifest(id, manifest);
    }
    const secretPath = join(tmp, "infra", "docker", "secrets", "secrets-key");
    expect(() => readFileSync(secretPath)).toThrow(/ENOENT/);

    await renderComposeForRepo({
      rootDir: tmp,
      domain: "example.com",
      services: ["api,data-manager"],
    });
    const key = readFileSync(secretPath, "utf8");
    const yaml = readFileSync(generatedCompose(), "utf8");

    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(key, "base64url")).toHaveLength(32);
    expect(yaml).not.toContain(key);
    expect(yaml).not.toMatch(/OPENMAPX_SECRETS_KEY:/);
    expect(yaml.match(/secrets-key:\/run\/secrets\/secrets-key:ro/g)).toHaveLength(1);
    const api = renderedService(yaml, "api");
    expect(api.environment?.OPENMAPX_SECRETS_KEY_FILE).toBe("/run/secrets/secrets-key");
    expect(
      api.volumes?.some((mount) => mount.endsWith("/secrets-key:/run/secrets/secrets-key:ro")),
    ).toBe(true);
    const dataManager = JSON.stringify(renderedService(yaml, "data-manager"));
    expect(dataManager).not.toContain("OPENMAPX_SECRETS_KEY");
    expect(dataManager).not.toContain("secrets-key");

    await renderComposeForRepo({
      rootDir: tmp,
      domain: "example.com",
      services: ["api,data-manager"],
    });
    expect(readFileSync(secretPath, "utf8")).toBe(key);
    expect(statSync(secretPath).mode & 0o777).toBe(0o444);
  });

  it("creates the stores and selection view before mounting them read-only into the API", async () => {
    for (const id of ["api", "data-manager", "ops-agent", "motis", "postgis", "redis"]) {
      const manifest = JSON.parse(
        readFileSync(join(REPO_ROOT, "services", id, "service.json"), "utf8"),
      ) as Record<string, unknown>;
      writeManifest(id, manifest);
    }
    await renderComposeForRepo({
      rootDir: tmp,
      domain: "example.com",
      services: ["api,data-manager"],
    });

    const state = join(tmp, "infra", "docker", "state", "ops-agent");
    for (const store of [
      "custom-integrations",
      "community",
      "integrations",
      "extensions",
      "release-updates",
      "backup-status",
    ]) {
      expect(statSync(join(state, store)).mode & 0o777).toBe(0o700);
    }
    expect(readdirSync(join(state, "custom-integrations"))).toEqual([]);
    const yaml = readFileSync(generatedCompose(), "utf8");
    const api = renderedService(yaml, "api");
    // Relative to the generation, inside infra/docker/state/ops-agent.
    expect(api.volumes).toContain(
      "../../custom-integrations:${OPENMAPX_CUSTOM_INTEGRATIONS_DIR:-/app/custom_integrations}:ro",
    );
    expect(yaml).not.toContain("/custom_integrations:${");
    // The agent's integration records, at a fixed path no setting moves, never writable.
    expect(api.volumes).toContain("../../integrations:/var/lib/openmapx/integration-records:ro");
    expect(api.volumes).toContain(
      "../../../api/selection:/app/infra/docker/state/api/selection:ro",
    );
    expect(api.volumes?.some((mount) => mount.includes("extension-settings"))).toBe(false);
    expect(api.volumes).toContain("../../../host-status:/app/infra/docker/state/host-status:ro");
    expect(api.volumes).toContain("../../../../backups:/app/infra/docker/backups:ro");
    // No other agent state, especially the generation and its secret files.
    expect(api.volumes?.filter((mount) => /^\.\.\/\.\.\/[^.]/.test(mount))).toEqual([
      "../../custom-integrations:${OPENMAPX_CUSTOM_INTEGRATIONS_DIR:-/app/custom_integrations}:ro",
      "../../integrations:/var/lib/openmapx/integration-records:ro",
      "../../community:/app/infra/docker/state/ops-agent/community:ro",
      "../../extensions:/app/infra/docker/state/ops-agent/extensions:ro",
      "../../release-updates:/app/infra/docker/state/ops-agent/release-updates:ro",
      "../../backup-status:/app/infra/docker/state/ops-agent/backup-status:ro",
    ]);
  });

  it("mounts only the Transitous API keys directory into data-manager, where it reads them", async () => {
    for (const id of ["api", "data-manager", "ops-agent", "motis", "postgis", "redis"]) {
      const manifest = JSON.parse(
        readFileSync(join(REPO_ROOT, "services", id, "service.json"), "utf8"),
      ) as Record<string, unknown>;
      writeManifest(id, manifest);
    }
    await renderComposeForRepo({
      rootDir: tmp,
      domain: "example.com",
      services: ["api,data-manager"],
    });

    const keysDirectory = join(tmp, "infra", "docker", "secrets", "transitous-api-keys");
    expect(readdirSync(keysDirectory)).toEqual(["api-keys.json"]);
    expect(readFileSync(join(keysDirectory, "api-keys.json"), "utf8")).toBe("{}\n");
    expect(statSync(join(keysDirectory, "api-keys.json")).mode & 0o777).toBe(0o600);
    const yaml = readFileSync(generatedCompose(), "utf8");
    const dataManager = renderedService(yaml, "data-manager");
    // The directory, read-only, at the path data-manager reads by default.
    expect(dataManager.volumes).toContain(
      "../../../../secrets/transitous-api-keys:/config/transitous:ro",
    );
    expect(JSON.stringify(dataManager)).not.toContain("services/motis/tools/transitous");
    expect(yaml.match(/transitous-api-keys/g)).toHaveLength(1);
  });

  it("mounts Traefik's static file from the generation and its dynamic directory from the agent's state", async () => {
    writeManifest(
      "traefik",
      JSON.parse(readFileSync(join(REPO_ROOT, "services", "traefik", "service.json"), "utf8")),
    );
    const config = join(tmp, "services", "traefik", "config");
    mkdirSync(join(config, "dynamic"), { recursive: true });
    writeFileSync(join(config, "traefik.yml"), "log: {}\n");
    writeFileSync(join(config, "dynamic", "middlewares.yml"), "http: {}\n");
    await renderComposeForRepo({ rootDir: tmp, domain: "example.com", services: ["traefik"] });
    const yaml = readFileSync(generatedCompose(), "utf8");
    expect(yaml).toContain("- ./traefik/traefik.yml:/etc/traefik/traefik.yml:ro");
    expect(yaml).toContain("- ../../traefik/dynamic:/etc/traefik/dynamic:ro");
    expect(yaml).not.toContain("services/traefik/config");
    expect(permissions(currentGenerationFile("traefik", "traefik.yml"))).toBe(0o400);
    const dynamic = join(tmp, "infra", "docker", "state", "ops-agent", "traefik", "dynamic");
    expect(readdirSync(dynamic).sort()).toEqual(["generated-routes.yml", "middlewares.yml"]);
    expect(permissions(dynamic)).toBe(0o700);
    expect(existsSync(join(config, "dynamic", "generated-routes.yml"))).toBe(false);
  });

  /** Martin in a checkout, and a release of it as its operations-agent image prints it. */
  function martinCheckout() {
    const manifest = {
      ...baseManifest,
      id: "martin",
      bindMounts: [{ source: "config/martin.yaml", target: "/etc/martin/martin.yaml" }],
    };
    writeManifest("martin", manifest);
    const config = join(tmp, "services", "martin", "config");
    mkdirSync(config, { recursive: true });
    const shipped = "listen_addresses: 0.0.0.0:3000\n";
    writeFileSync(join(config, "martin.yaml"), shipped);
    const sha = (text: string) => createHash("sha256").update(text).digest("hex");
    /** Selects the release built from `revision`, whose martin.yaml is `yaml`. */
    const select = (revision: string | null, yaml: string) =>
      vi.mocked(selectedReleaseServiceFiles).mockResolvedValue({
        files: {
          origin: "release",
          files: new Map([
            [
              "martin/config/martin.yaml",
              {
                serviceId: "martin",
                path: "config/martin.yaml",
                executable: false,
                bytes: Buffer.from(yaml),
                sha256: sha(yaml),
              },
            ],
          ]),
          manifests: new Map([["martin", sha(JSON.stringify(manifest))]]),
          missing: [],
        },
        release: "r1",
        image: "ghcr.io/openmapx/ops-agent@sha256:1",
        revision,
      });
    const render = () =>
      renderComposeForRepo({ rootDir: tmp, domain: "example.com", services: ["martin"] });
    const mountedFile = () => {
      const line = readFileSync(generatedCompose(), "utf8")
        .split("\n")
        .find((entry) => entry.includes(":/etc/martin/martin.yaml"));
      return readFileSync(
        join(dirname(generatedCompose()), line?.trim().replace(/^- /, "").split(":")[0] ?? ""),
        "utf8",
      );
    };
    const overrides = join(tmp, "infra", "docker", "overrides");
    /** Puts `text` in place of the release's martin.yaml, as an operator's override. */
    const override = (text: string) => {
      const directory = join(overrides, "services", "martin", "config");
      mkdirSync(directory, { recursive: true, mode: 0o755 });
      for (const path of ["", "services", "services/martin", "services/martin/config"]) {
        chmodSync(join(overrides, path), 0o755);
      }
      writeFileSync(join(directory, "martin.yaml"), text);
      chmodSync(join(directory, "martin.yaml"), 0o644);
    };
    return { manifest, config, shipped, select, render, mountedFile, overrides, override };
  }

  it("renders a selected release's files and uses an override in place of one", async () => {
    const f = martinCheckout();
    try {
      f.select("a".repeat(40), f.shipped);
      await f.render();
      expect(f.mountedFile()).toBe(f.shipped);

      // An override replaces the release's file, and is said as information.
      const edited = "listen_addresses: 0.0.0.0:3001\n";
      f.override(edited);
      // log.info writes to stdout, log.warn to stderr with ⚠.
      const infos = vi.spyOn(console, "log").mockImplementation(() => {});
      const warnings = vi.spyOn(console, "error").mockImplementation(() => {});
      await f.render();
      expect(infos.mock.calls.flat().map(String)).toContainEqual(
        "Service file overrides in use, in place of the release's files (infra/docker/overrides/services): martin/config/martin.yaml.",
      );
      expect(warnings.mock.calls.flat().join("\n")).not.toMatch(/overrides in use/);
      infos.mockRestore();
      warnings.mockRestore();
      expect(f.mountedFile()).toBe(edited);
    } finally {
      vi.mocked(selectedReleaseServiceFiles).mockResolvedValue("none");
    }
  });

  it("renders without comparing the checkout's service files to the release", async () => {
    const f = martinCheckout();
    const printed: string[] = [];
    const spies = (["log", "error", "warn"] as const).map((stream) =>
      vi.spyOn(console, stream).mockImplementation((line: unknown) => {
        printed.push(String(line));
      }),
    );
    try {
      f.select(null, f.shipped);
      // A checkout whose file and manifest differ from the release's.
      writeFileSync(join(f.config, "martin.yaml"), "listen_addresses: 0.0.0.0:3001\n");
      writeManifest("martin", { ...f.manifest, version: "2.0.0" });
      await f.render();
      expect(f.mountedFile()).toBe(f.shipped);
      expect(printed.join("\n")).not.toContain("git checkout");
      expect(printed.join("\n")).not.toContain("differ from the selected release");
    } finally {
      for (const spy of spies) spy.mockRestore();
      vi.mocked(selectedReleaseServiceFiles).mockResolvedValue("none");
    }
  });

  it("bootstraps distinct database role passwords that only their own services mount", async () => {
    for (const id of ["api", "data-manager", "ops-agent", "motis", "postgis", "redis"]) {
      const manifest = JSON.parse(
        readFileSync(join(REPO_ROOT, "services", id, "service.json"), "utf8"),
      ) as Record<string, unknown>;
      writeManifest(id, manifest);
    }

    await renderComposeForRepo({
      rootDir: tmp,
      domain: "example.com",
      services: ["postgis,api,data-manager,ops-agent"],
    });
    const secretDir = join(tmp, "infra", "docker", "secrets");
    const api = readFileSync(join(secretDir, "postgres-api-password"), "utf8");
    const dataManager = readFileSync(join(secretDir, "postgres-data-manager-password"), "utf8");
    const yaml = readFileSync(generatedCompose(), "utf8");
    const rendered = parseYaml(yaml) as {
      services: Record<string, { environment?: Record<string, string>; volumes?: string[] }>;
    };
    const mounts = (id: string) => (rendered.services[id]?.volumes ?? []).join("\n");

    expect(api).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(dataManager).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(api).not.toBe(dataManager);
    expect(yaml).not.toContain(api);
    expect(yaml).not.toContain(dataManager);
    expect(mounts("postgis")).toContain("postgres-api-password:/run/secrets/postgres-api-password");
    expect(mounts("postgis")).toContain("postgres-data-manager-password");
    expect(mounts("api")).toContain("postgres-api-password");
    expect(mounts("api")).not.toContain("postgres-data-manager-password");
    expect(mounts("data-manager")).toContain("postgres-data-manager-password");
    expect(mounts("data-manager")).not.toContain("postgres-api-password");
    expect(rendered.services.api?.environment?.DATABASE_URL).toBe(
      "postgresql://openmapx_api@openmapx-postgis:5432/openmapx",
    );
    expect(rendered.services["data-manager"]?.environment?.DATABASE_URL).toBe(
      "postgresql://openmapx_data_manager@openmapx-postgis:5432/openmapx",
    );

    await renderComposeForRepo({
      rootDir: tmp,
      domain: "example.com",
      services: ["postgis,api,data-manager,ops-agent"],
    });
    expect(readFileSync(join(secretDir, "postgres-api-password"), "utf8")).toBe(api);
    expect(readFileSync(join(secretDir, "postgres-data-manager-password"), "utf8")).toBe(
      dataManager,
    );
  });

  it("bootstraps one data-manager token per caller and mounts each only where it belongs", async () => {
    for (const id of ["api", "data-manager", "ops-agent", "motis", "postgis", "redis"]) {
      const manifest = JSON.parse(
        readFileSync(join(REPO_ROOT, "services", id, "service.json"), "utf8"),
      ) as Record<string, unknown>;
      writeManifest(id, manifest);
    }

    await renderComposeForRepo({
      rootDir: tmp,
      domain: "example.com",
      services: ["postgis,api,data-manager,ops-agent"],
    });
    const secretDir = join(tmp, "infra", "docker", "secrets");
    const callers = ["api", "ops-agent", "host-cli"] as const;
    const tokens = callers.map((caller) =>
      readFileSync(join(secretDir, `data-manager-${caller}-token`), "utf8"),
    );
    const yaml = readFileSync(generatedCompose(), "utf8");
    const rendered = parseYaml(yaml) as {
      services: Record<string, { environment?: Record<string, string>; volumes?: string[] }>;
    };
    const mounts = (id: string) => (rendered.services[id]?.volumes ?? []).join("\n");

    for (const token of tokens) {
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(yaml).not.toContain(token);
    }
    expect(new Set(tokens).size).toBe(3);
    for (const caller of callers)
      expect(mounts("data-manager")).toContain(`data-manager-${caller}-token`);
    expect(mounts("api")).toContain("data-manager-api-token");
    expect(mounts("api")).not.toMatch(/data-manager-(ops-agent|host-cli)-token/);
    expect(mounts("ops-agent")).toContain("data-manager-ops-agent-token");
    expect(mounts("ops-agent")).not.toMatch(/data-manager-(api|host-cli)-token/);
    expect(rendered.services.api?.environment?.DATA_MANAGER_TOKEN_FILE).toBe(
      "/run/secrets/data-manager-api-token",
    );
    expect(rendered.services["ops-agent"]?.environment?.DATA_MANAGER_TOKEN_FILE).toBe(
      "/run/secrets/data-manager-ops-agent-token",
    );
    expect(yaml).not.toContain("DATA_MANAGER_AUTH_TOKEN");

    await renderComposeForRepo({
      rootDir: tmp,
      domain: "example.com",
      services: ["postgis,api,data-manager,ops-agent"],
    });
    expect(
      callers.map((caller) =>
        readFileSync(join(secretDir, `data-manager-${caller}-token`), "utf8"),
      ),
    ).toEqual(tokens);
  });

  it("rejects pre-existing data-manager caller tokens that two callers share", async () => {
    writeManifest("alpha", { ...baseManifest, id: "alpha" });
    const secretDir = join(tmp, "infra", "docker", "secrets");
    mkdirSync(secretDir, { recursive: true, mode: 0o700 });
    const token = Buffer.alloc(32, 23).toString("base64url");
    writeFileSync(join(secretDir, "data-manager-api-token"), token, { mode: 0o444 });
    writeFileSync(join(secretDir, "data-manager-host-cli-token"), token, { mode: 0o444 });

    await expect(
      renderComposeForRepo({ rootDir: tmp, domain: "example.com", services: ["alpha"] }),
    ).rejects.toThrow("Data-manager caller tokens must be distinct");
  });

  it("rejects pre-existing identical database role passwords", async () => {
    writeManifest("alpha", { ...baseManifest, id: "alpha" });
    const secretDir = join(tmp, "infra", "docker", "secrets");
    mkdirSync(secretDir, { recursive: true, mode: 0o700 });
    const password = Buffer.alloc(32, 22).toString("base64url");
    writeFileSync(join(secretDir, "postgres-api-password"), password, { mode: 0o444 });
    writeFileSync(join(secretDir, "postgres-data-manager-password"), password, { mode: 0o444 });

    await expect(
      renderComposeForRepo({ rootDir: tmp, domain: "example.com", services: ["alpha"] }),
    ).rejects.toThrow("database passwords must be distinct");
  });

  it("rejects pre-existing identical ops-agent role tokens", async () => {
    writeManifest("alpha", { ...baseManifest, id: "alpha" });
    const secretDir = join(tmp, "infra", "docker", "secrets");
    mkdirSync(secretDir, { recursive: true, mode: 0o700 });
    const token = Buffer.alloc(32, 21).toString("base64url");
    writeFileSync(join(secretDir, "ops-agent-api-token"), token, { mode: 0o444 });
    writeFileSync(join(secretDir, "ops-agent-data-manager-token"), token, { mode: 0o444 });

    await expect(
      renderComposeForRepo({ rootDir: tmp, domain: "example.com", services: ["alpha"] }),
    ).rejects.toThrow("must be distinct");
  });
});

describe("rotateRedisPasswordForRepo", () => {
  async function bootstrapAuthFiles() {
    writeManifest("alpha", { ...baseManifest, id: "alpha" });
    await renderComposeForRepo({ rootDir: tmp, domain: "example.com", services: ["alpha"] });
    const secretDir = join(tmp, "infra", "docker", "secrets");
    return {
      secretDir,
      passwordPath: join(secretDir, "redis-password"),
      aclPath: join(secretDir, "redis-acl.conf"),
    };
  }

  function expectAclMatchesPassword(passwordPath: string, aclPath: string) {
    const password = readFileSync(passwordPath, "utf8");
    expect(readFileSync(aclPath, "utf8")).toBe(
      `user default on #${createHash("sha256").update(password).digest("hex")} ~* &* +@all\n`,
    );
  }

  it("requires the stopped-client confirmation, rotates without returning the secret, and rerenders stably", async () => {
    writeManifest("alpha", { ...baseManifest, id: "alpha" });
    await renderComposeForRepo({ rootDir: tmp, domain: "example.com", services: ["alpha"] });
    const secretDir = join(tmp, "infra", "docker", "secrets");
    const passwordPath = join(secretDir, "redis-password");
    const aclPath = join(secretDir, "redis-acl.conf");
    const original = readFileSync(passwordPath, "utf8");

    expect(() =>
      rotateRedisPasswordForRepo({
        rootDir: tmp,
        confirmClientsStopped: false,
      }),
    ).toThrow(/clients must be stopped/);
    expect(readFileSync(passwordPath, "utf8")).toBe(original);

    const rotatedValue = Buffer.alloc(32, 18).toString("base64url");
    const result = rotateRedisPasswordForRepo({
      rootDir: tmp,
      confirmClientsStopped: true,
      randomBytes: () => Buffer.alloc(32, 18),
    });

    expect(result).toEqual({ passwordPath, aclPath });
    expect(JSON.stringify(result)).not.toContain(rotatedValue);
    expect(readFileSync(passwordPath, "utf8")).toBe(rotatedValue);
    expect(readFileSync(aclPath, "utf8")).toBe(
      `user default on #${createHash("sha256").update(rotatedValue).digest("hex")} ~* &* +@all\n`,
    );

    await renderComposeForRepo({ rootDir: tmp, domain: "example.com", services: ["alpha"] });
    expect(readFileSync(passwordPath, "utf8")).toBe(rotatedValue);
  });

  it("prepares the derived ACL before committing the password", async () => {
    const { passwordPath, aclPath } = await bootstrapAuthFiles();
    const originalPassword = readFileSync(passwordPath, "utf8");
    const oldAcl = readFileSync(aclPath, "utf8");

    expect(() =>
      rotateRedisPasswordForRepo({
        rootDir: tmp,
        confirmClientsStopped: true,
        randomBytes: () => Buffer.alloc(32, 21),
        aclTemporaryFileOps: {
          fsync: () => {
            throw new Error("injected-acl-fsync-failure");
          },
        },
      }),
    ).toThrow(/ACL candidate preparation failed/);
    expect(readFileSync(passwordPath, "utf8")).toBe(originalPassword);
    expect(readFileSync(aclPath, "utf8")).toBe(oldAcl);
  });

  it.each(["symlink", "hardlink", "directory"] as const)(
    "rejects a malformed %s ACL target before changing the password",
    async (kind) => {
      const { secretDir, passwordPath, aclPath } = await bootstrapAuthFiles();
      const originalPassword = readFileSync(passwordPath, "utf8");
      if (kind === "symlink") {
        const outside = join(tmp, "outside-acl");
        writeFileSync(outside, "not-authoritative");
        rmSync(aclPath);
        symlinkSync(outside, aclPath);
      } else if (kind === "hardlink") {
        linkSync(aclPath, join(secretDir, "acl-alias"));
      } else {
        rmSync(aclPath);
        mkdirSync(aclPath);
      }

      expect(() =>
        rotateRedisPasswordForRepo({
          rootDir: tmp,
          confirmClientsStopped: true,
          randomBytes: () => Buffer.alloc(32, 22),
        }),
      ).toThrow(/ACL target preflight failed/);
      expect(readFileSync(passwordPath, "utf8")).toBe(originalPassword);
    },
  );

  it("applies the ACL owner-policy seam before changing the password", async () => {
    const { passwordPath } = await bootstrapAuthFiles();
    const originalPassword = readFileSync(passwordPath, "utf8");
    const options = {
      rootDir: tmp,
      confirmClientsStopped: true,
      randomBytes: () => Buffer.alloc(32, 23),
      aclTargetMetadataValidator: () => {
        throw new Error("injected ACL owner mismatch");
      },
    } as Parameters<typeof rotateRedisPasswordForRepo>[0];

    expect(() => rotateRedisPasswordForRepo(options)).toThrow(/ACL target preflight failed.*owner/);
    expect(readFileSync(passwordPath, "utf8")).toBe(originalPassword);
  });

  it("reports a post-password ACL integrity race and recovers by rendering while clients stay stopped", async () => {
    const { secretDir, passwordPath, aclPath } = await bootstrapAuthFiles();
    const rotatedPassword = Buffer.alloc(32, 27).toString("base64url");
    const options = {
      rootDir: tmp,
      confirmClientsStopped: true,
      randomBytes: () => Buffer.alloc(32, 27),
      rotationHooks: {
        afterPasswordCommitted: () => {
          const replacement = join(secretDir, "concurrent-acl");
          writeFileSync(replacement, "concurrent-valid-target\n", { mode: 0o444 });
          renameSync(replacement, aclPath);
        },
      },
    } as Parameters<typeof rotateRedisPasswordForRepo>[0];

    expect(() => rotateRedisPasswordForRepo(options)).toThrow(
      /password commit succeeded but the ACL commit failed.*target integrity/,
    );
    expect(readFileSync(passwordPath, "utf8")).toBe(rotatedPassword);

    await renderComposeForRepo({ rootDir: tmp, domain: "example.com", services: ["alpha"] });
    expectAclMatchesPassword(passwordPath, aclPath);
  });

  it("classifies a post-rename password verification race as crossed-boundary and recovers by rendering", async () => {
    const { secretDir, passwordPath, aclPath } = await bootstrapAuthFiles();
    const concurrentPassword = Buffer.alloc(32, 29).toString("base64url");
    const options = {
      rootDir: tmp,
      confirmClientsStopped: true,
      randomBytes: () => Buffer.alloc(32, 28),
      passwordReplacementHooks: {
        afterRename: () => {
          const replacement = join(secretDir, "concurrent-password");
          writeFileSync(replacement, concurrentPassword, { mode: 0o444 });
          renameSync(replacement, passwordPath);
        },
      },
    } as Parameters<typeof rotateRedisPasswordForRepo>[0];

    let rotationError: Error | undefined;
    try {
      rotateRedisPasswordForRepo(options);
    } catch (error) {
      rotationError = error as Error;
    }
    expect(rotationError?.message).toMatch(
      /password commit crossed the rename boundary.*keep Redis clients stopped.*compose render/,
    );
    expect(rotationError?.message).not.toMatch(/without changing the password/);
    expect(readFileSync(passwordPath, "utf8")).toBe(concurrentPassword);

    await renderComposeForRepo({ rootDir: tmp, domain: "example.com", services: ["alpha"] });
    expectAclMatchesPassword(passwordPath, aclPath);
  });

  it("reconciles a render that observed the password before a concurrent rotation", async () => {
    const { passwordPath, aclPath } = await bootstrapAuthFiles();
    const concurrentPassword = Buffer.alloc(32, 24).toString("base64url");
    let interleaved = false;
    const options = {
      rootDir: tmp,
      domain: "example.com",
      services: ["alpha"],
      redisAuthHooks: {
        afterPasswordObserved: () => {
          if (interleaved) return;
          interleaved = true;
          rotateRedisPasswordForRepo({
            rootDir: tmp,
            confirmClientsStopped: true,
            randomBytes: () => Buffer.alloc(32, 24),
          });
        },
      },
    } as Parameters<typeof renderComposeForRepo>[0];

    await renderComposeForRepo(options);
    expect(readFileSync(passwordPath, "utf8")).toBe(concurrentPassword);
    expectAclMatchesPassword(passwordPath, aclPath);
  });

  it("reconciles overlapping rotations to the authoritative password", async () => {
    const { passwordPath, aclPath } = await bootstrapAuthFiles();
    const lastPassword = Buffer.alloc(32, 26).toString("base64url");
    let interleaved = false;
    const options = {
      rootDir: tmp,
      confirmClientsStopped: true,
      randomBytes: () => Buffer.alloc(32, 25),
      redisAuthHooks: {
        afterPasswordObserved: () => {
          if (interleaved) return;
          interleaved = true;
          rotateRedisPasswordForRepo({
            rootDir: tmp,
            confirmClientsStopped: true,
            randomBytes: () => Buffer.alloc(32, 26),
          });
        },
      },
    } as Parameters<typeof rotateRedisPasswordForRepo>[0];

    rotateRedisPasswordForRepo(options);
    expect(readFileSync(passwordPath, "utf8")).toBe(lastPassword);
    expectAclMatchesPassword(passwordPath, aclPath);
  });

  it("fails explicitly when bounded reconciliation cannot catch continuous churn", async () => {
    const { passwordPath } = await bootstrapAuthFiles();
    const options = {
      rootDir: tmp,
      domain: "example.com",
      services: ["alpha"],
      redisAuthHooks: {
        afterPasswordObserved: (attempt: number) => {
          rotatePlatformSecretFile(passwordPath, {
            randomBytes: () => Buffer.alloc(32, 40 + attempt),
          });
        },
      },
    } as Parameters<typeof renderComposeForRepo>[0];

    await expect(renderComposeForRepo(options)).rejects.toThrow(/continuous password churn/);
  });
});

describe("renderComposeForRepo and what the admin panel applied", () => {
  const ingest = {
    ...baseManifest,
    id: "ingest",
    configSchema: {
      type: "object",
      properties: {
        MODE: { type: "string", default: "standard" },
        NH_API_KEY: { type: "string", "x-openmapx-secret": true },
      },
    },
  };

  /** An admin apply that saved config and a vault secret for ingest without enabling it. */
  async function adminApply() {
    writeManifest("alpha", { ...baseManifest, id: "alpha" });
    writeManifest("ingest", ingest);
    const registry = new coreServices.ServiceRegistry({ rootDir: tmp });
    await registry.load();
    await coreServices.commitConfigurationGeneration({
      infraDir: join(tmp, "infra", "docker"),
      services: registry.list(),
      input: {
        domain: "example.com",
        selectedRoots: ["alpha"],
        serviceConfigs: [{ serviceId: "ingest", values: { MODE: "saved" } }],
        serviceSecrets: [{ serviceId: "ingest", values: { NH_API_KEY: "secret-value" } }],
      },
    });
  }

  afterEach(() => {
    delete process.env.SERVICE_INGEST_MODE;
  });

  it("keeps saved config and vault secrets, also for a service it enables later", async () => {
    await adminApply();

    await renderComposeForRepo({
      rootDir: tmp,
      domain: "example.com",
      services: ["alpha,ingest"],
    });
    const yaml = readFileSync(generatedCompose(), "utf-8");
    expect(yaml).toContain("MODE: saved");
    expect(yaml).toContain("NH_API_KEY_FILE: /run/secrets/NH_API_KEY");
    expect(
      readFileSync(currentGenerationFile(".generated-secrets", "ingest", "NH_API_KEY"), "utf-8"),
    ).toBe("secret-value");
  });

  it("replaces a saved value with a reference when the host env sets it", async () => {
    await adminApply();
    process.env.SERVICE_INGEST_MODE = "from-env";

    await renderComposeForRepo({ rootDir: tmp, domain: "example.com", services: ["ingest"] });
    const yaml = readFileSync(generatedCompose(), "utf-8");
    expect(yaml).toContain(`MODE: \${SERVICE_INGEST_MODE:-}`);
    expect(yaml).not.toContain("from-env");
  });
});

it("keeps adopted platform slots across CLI renders and an invocation domain override", async () => {
  writeManifest("alpha", {
    ...baseManifest,
    id: "alpha",
    container: {
      ...baseManifest.container,
      environment: {
        PUBLIC_ORIGIN: "https://${DOMAIN:-localhost}",
        OPENMAPX_REGION: "${OPENMAPX_REGION:-}",
        CONTACT: "${ACME_EMAIL:-admin@example.com}",
      },
    },
  });
  await renderComposeForRepo({ rootDir: tmp, services: ["alpha"] });
  const registry = new coreServices.ServiceRegistry({ rootDir: tmp });
  await registry.load();
  const platform = {
    version: 1 as const,
    domain: { source: "database" as const, value: "adopted.example.test" },
    acmeEmail: { source: "database" as const, value: "operator@example.test" },
    defaultRegion: { source: "database" as const, value: "europe/germany" },
  };
  await coreServices.commitConfigurationGeneration({
    infraDir: join(tmp, "infra/docker"),
    services: registry.list(),
    input: {
      domain: "adopted.example.test",
      platform,
      selectedRoots: ["alpha"],
      serviceConfigs: [],
      serviceSecrets: [],
    },
  });
  const previousRoot = process.env.OPENMAPX_ROOT_DIR;
  const previousRegion = process.env.OPENMAPX_REGION;
  try {
    process.env.OPENMAPX_ROOT_DIR = tmp;
    process.env.OPENMAPX_REGION = "europe/france";
    const { resolveOsmRegion } = await import("../src/lib/env-defaults");
    expect(resolveOsmRegion(undefined)).toEqual({ value: "europe/germany" });
    expect(resolveOsmRegion("europe/austria")).toEqual({ value: "europe/austria" });
  } finally {
    if (previousRoot === undefined) delete process.env.OPENMAPX_ROOT_DIR;
    else process.env.OPENMAPX_ROOT_DIR = previousRoot;
    if (previousRegion === undefined) delete process.env.OPENMAPX_REGION;
    else process.env.OPENMAPX_REGION = previousRegion;
  }
  await renderComposeForRepo({ rootDir: tmp, services: ["alpha"] });
  expect(readFileSync(generatedCompose(), "utf8")).toContain(
    "PUBLIC_ORIGIN: https://adopted.example.test",
  );
  expect(readFileSync(generatedCompose(), "utf8")).toContain("OPENMAPX_REGION: europe/germany");
  expect(coreServices.readAppliedPlatformConfiguration(join(tmp, "infra/docker"))).toEqual(
    platform,
  );
  await renderComposeForRepo({ rootDir: tmp, services: ["alpha"], domain: "once.example.test" });
  expect(readFileSync(generatedCompose(), "utf8")).toContain(
    "PUBLIC_ORIGIN: https://once.example.test",
  );
  expect(coreServices.readAppliedPlatformConfiguration(join(tmp, "infra/docker"))).toEqual(
    platform,
  );
  await renderComposeForRepo({ rootDir: tmp, services: ["alpha"] });
  expect(readFileSync(generatedCompose(), "utf8")).toContain(
    "PUBLIC_ORIGIN: https://adopted.example.test",
  );
});

it("allows an explicit domain override when the unrelated host domain is malformed", async () => {
  const previous = process.env.DOMAIN;
  process.env.DOMAIN = "https://old-invalid.example.test";
  try {
    writeManifest("demo", { ...baseManifest, id: "demo" });
    const result = await renderComposeForRepo({
      rootDir: tmp,
      domain: "maps.example.test",
      services: ["demo"],
    });
    expect(result.enabledServiceIds).toContain("demo");
  } finally {
    if (previous === undefined) delete process.env.DOMAIN;
    else process.env.DOMAIN = previous;
  }
});
