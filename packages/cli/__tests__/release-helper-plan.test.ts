import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { ReleasePlanAttempt, ReleaseUpdateRecord } from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import { buildReleasePlan, runPlanMode } from "../src/release-helper/plan";
import { renderCandidate } from "../src/release-helper/render";
import { runReleaseHelper } from "../src/release-helper/run";
import {
  candidateOf,
  editService,
  emptyInstance,
  imageIdOf,
  releaseWith,
} from "./helpers/release-helper-instance";

interface DockerCall {
  args: string[];
  env: Record<string, string | undefined>;
}
const docker = vi.hoisted(() => {
  const calls: DockerCall[] = [];
  return {
    calls: () => calls,
    containers: [] as {
      id: string;
      serviceId: string;
      image: string;
      hash: string;
      version: string;
      /** The Compose project's config files and working directory, as Compose labels them. */
      file: string;
      workingDir: string;
      /** Labels that replace the ones above; null leaves a label out. */
      labels?: Record<string, string | null>;
    }[],
    /** The `PG_MAJOR` each local image sets, the volumes Docker has and what the volume probe lists. */
    engines: null as { majors: Record<string, number>; volumes: string[]; listing: string } | null,
    reset() {
      calls.length = 0;
      this.containers = [];
      this.engines = null;
    },
  };
});

/** `docker compose config --hash` stand-in: a digest of the service's rendered definition. */
function serviceHash(composeFile: string, serviceId: string): string {
  const definition = parseYaml(readFileSync(composeFile, "utf8")).services?.[serviceId];
  if (!definition) throw Error(`no such service: ${serviceId}`);
  return createHash("sha256").update(JSON.stringify(definition)).digest("hex");
}

vi.mock("execa", async (original) => ({
  ...(await original<typeof import("execa")>()),
  execa: vi.fn(async (name: string, args: string[], options: { env?: DockerCall["env"] }) => {
    if (name !== "docker") throw Error("Unexpected external process");
    docker.calls().push({ args, env: { ...options?.env } });
    const hashAt = args.indexOf("--hash");
    if (args.join(" ") === "compose version --short") return { stdout: "v5.7.2" };
    if (args[0] === "compose" && hashAt > 0) {
      const file = args[args.indexOf("-f") + 1] ?? "";
      const ids = (args[hashAt + 1] ?? "").split(",");
      return { stdout: ids.map((id) => `${id} ${serviceHash(file, id)}`).join("\n") };
    }
    const engines = docker.engines;
    if (engines && args[0] === "image" && args[1] === "inspect") {
      const major = engines.majors[args.at(-1) ?? ""];
      if (major === undefined) throw Error("No such image");
      return { stdout: JSON.stringify([`PG_MAJOR=${major}`]) };
    }
    if (engines && args[0] === "volume" && args[1] === "ls")
      return { stdout: engines.volumes.join("\n") };
    if (engines && args[0] === "ps") return { stdout: "" };
    if (engines && args[0] === "run") return { stdout: engines.listing };
    if (args[0] === "container" && args[1] === "ls")
      return { stdout: docker.containers.map((container) => container.id).join("\n") };
    if (args[0] === "container" && args[1] === "inspect")
      return {
        stdout: docker.containers
          .filter((container) => args.includes(container.id))
          .map((container) =>
            JSON.stringify({
              id: container.id,
              image: container.image,
              labels: Object.fromEntries(
                Object.entries({
                  "com.docker.compose.project": "openmapx",
                  "com.docker.compose.service": container.serviceId,
                  "com.docker.compose.oneoff": "False",
                  "com.docker.compose.config-hash": container.hash,
                  "com.docker.compose.version": container.version,
                  "com.docker.compose.project.config_files": container.file,
                  "com.docker.compose.project.working_dir": container.workingDir,
                  ...container.labels,
                }).filter(([, value]) => value !== null),
              ),
            }),
          )
          .join("\n"),
      };
    throw Error(`Unexpected docker ${args.join(" ")}`);
  }),
}));

const roots: string[] = [];
let rootDir: string;
let infraDir: string;
let temporaryRoot: string;
const current = releaseWith();
const savedEnv = { ...process.env };

/** Two committed generations, the second current, and one running container per enabled service. */
async function installed(): Promise<void> {
  const authority = await coreServices.captureReleaseServiceAuthority(rootDir);
  const imageIds = async (references: Readonly<Record<string, string>>) =>
    Object.fromEntries(
      Object.entries(references).map(([id, reference]) => [id, imageIdOf(reference)]),
    );
  for (let index = 0; index < 2; index++)
    await coreServices.commitConfigurationGeneration({
      infraDir,
      services: authority.services,
      input: {
        domain: "maps.example.org",
        selectedRoots: [...coreServices.DEFAULT_SELECTED_SERVICE_IDS],
        serviceConfigs: [],
        serviceSecrets: [],
      },
      release: current,
      imageIds,
    });
  const revisionId = coreServices.currentConfigurationGeneration(infraDir) ?? "";
  const file = realpathSync(coreServices.configurationGenerationComposeFile(infraDir, revisionId));
  const recorded = JSON.parse(readFileSync(join(dirname(file), "images.json"), "utf8"));
  const recordedIds: Record<string, string> = recorded.images ?? recorded;
  // A stack command names the generation's own compose file and its Compose base.
  const workingDir = coreServices.configurationGenerationBasePath(
    realpathSync(infraDir),
    revisionId,
  );
  docker.containers = Object.keys(parseYaml(readFileSync(file, "utf8")).services).map(
    (serviceId) => ({
      id: createHash("sha256").update(serviceId).digest("hex"),
      serviceId,
      image: recordedIds[serviceId] ?? imageIdOf(serviceId),
      hash: serviceHash(file, serviceId),
      version: "5.7.2",
      file,
      workingDir,
    }),
  );
}

const newPin = (name: string) => `ghcr.io/openmapx/${name}@sha256:${"7".repeat(64)}`;
const nextRelease = () =>
  releaseWith(
    Object.fromEntries(coreServices.RELEASE_IMAGE_NAMES.map((name) => [name, newPin(name)])),
    "v1.0.2",
  );

function planAttempt(to: ReleaseUpdateRecord["to"]): ReleasePlanAttempt {
  return { version: 1, attemptId: "6f1c2b4a-8d7e-4c3b-9a5f-1e2d3c4b5a69", mode: "plan", to };
}

/** Writes a plan attempt as a launcher would; `version` may be one this release does not speak. */
function attemptFile(overrides: { version?: number } = {}, to = candidateOf(current)): string {
  const directory = coreServices.releasePlanDirectory(infraDir, to.manifestDigest);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, "attempt.json");
  writeFileSync(path, `${JSON.stringify({ ...planAttempt(to), ...overrides })}\n`, {
    mode: 0o600,
  });
  return path;
}

const planEnv = () => ({
  OPENMAPX_ROOT_DIR: rootDir,
  OPENMAPX_RELEASE_HELPER_ATTEMPT: attemptFile(),
});

beforeEach(async () => {
  docker.reset();
  // Other test files render into the shared temporary directory at the same time.
  temporaryRoot = mkdtempSync(join(tmpdir(), "openmapx-plan-test-"));
  roots.push(temporaryRoot);
  process.env.TMPDIR = temporaryRoot;
  rootDir = emptyInstance();
  roots.push(rootDir);
  infraDir = join(rootDir, "infra", "docker");
  await installed();
  docker.calls().length = 0;
});

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** The plan renders' temporaries in this test's own temporary directory. */
function planTemporaries(): string[] {
  return readdirSync(temporaryRoot).filter((name) => name.startsWith("openmapx-release-plan-"));
}

it("keeps a host plan in memory without writing the agent's shared preview", async () => {
  const candidate = candidateOf(nextRelease());
  const plan = await buildReleasePlan({ rootDir, attempt: planAttempt(candidate) });
  expect(plan.images).toContain(newPin("api"));
  const shared = coreServices.releasePlanDirectory(infraDir, candidate.manifestDigest);
  expect(existsSync(join(shared, "plan.json"))).toBe(false);
  expect(planTemporaries()).toEqual([]);
});

it("writes the images and the services the update will recreate, and commits nothing", async () => {
  const before = coreServices.currentConfigurationGeneration(infraDir);
  const postgisImage = `ghcr.io/baosystems/postgis:18-3.6@sha256:${"6".repeat(64)}`;
  editService(rootDir, "postgis", (manifest) => {
    manifest.container.digest = `sha256:${"6".repeat(64)}`;
  });
  expect(tmpdir()).toBe(temporaryRoot);
  expect(planTemporaries()).toEqual([]);
  const candidate = candidateOf(nextRelease());

  const plan = await runPlanMode({ rootDir, attempt: planAttempt(candidate) });

  expect(plan.recreate).toEqual(
    expect.arrayContaining(["postgis", "api", "web", "data-manager", "ops-agent"]),
  );
  expect(plan.recreate.indexOf("postgis")).toBeLessThan(plan.recreate.indexOf("api"));
  expect(plan.recreate.at(-1)).toBe("ops-agent");
  expect(plan.images).toContain(postgisImage);
  expect(plan.images).toContain(newPin("api"));
  expect(coreServices.currentConfigurationGeneration(infraDir)).toBe(before);
  const written = join(
    coreServices.releasePlanDirectory(infraDir, candidate.manifestDigest),
    "plan.json",
  );
  expect(JSON.parse(readFileSync(written, "utf8"))).toEqual(plan);
  expect(planTemporaries()).toEqual([]);
  const renderedIn = join(temporaryRoot, "openmapx-release-plan-");
  expect(
    docker.calls().some(({ args }) => (args[args.indexOf("-f") + 1] ?? "").startsWith(renderedIn)),
  ).toBe(true);
});

/** The postgis image the current generation pins. */
function currentPostgis(): string {
  const revisionId = coreServices.currentConfigurationGeneration(infraDir) ?? "";
  const file = coreServices.configurationGenerationComposeFile(infraDir, revisionId);
  return String(parseYaml(readFileSync(file, "utf8")).services.postgis.image);
}

/**
 * A candidate whose postgis image sets major 19, over a volume holding the
 * listed clusters. The candidate is not local unless `pulled`: a plan runs
 * before its images are pulled.
 */
function nextPostgisMajor(listing: string, { pulled = false } = {}): string {
  const candidatePostgis = `ghcr.io/baosystems/postgis:19-3.6@sha256:${"6".repeat(64)}`;
  editService(rootDir, "postgis", (manifest) => {
    manifest.container.tag = "19-3.6";
    manifest.container.digest = `sha256:${"6".repeat(64)}`;
  });
  docker.engines = {
    majors: { [currentPostgis()]: 18, ...(pulled ? { [candidatePostgis]: 19 } : {}) },
    volumes: ["openmapx_openmapx-pgdata"],
    listing,
  };
  return candidatePostgis;
}

it("renders a held service with the current pin", async () => {
  const currentPostgisImage = currentPostgis();
  editService(rootDir, "postgis", (manifest) => {
    manifest.container.tag = "19-3.6";
  });
  const render = await renderCandidate({
    rootDir,
    update: { to: candidateOf(current) },
    commit: false,
    holds: { postgis: currentPostgisImage },
  });
  roots.push(dirname(render.composeFile));
  expect(render.imageReferences).toContain(currentPostgisImage);
  expect(render.held).toEqual({ postgis: currentPostgisImage });
});

it("leaves a new PostgreSQL major that is not pulled yet undecided, so the plan pulls it for apply to decide", async () => {
  const candidatePostgis = nextPostgisMajor("18\n");
  const plan = await runPlanMode({ rootDir, attempt: planAttempt(candidateOf(nextRelease())) });
  expect(plan.images).toContain(candidatePostgis);
  expect(plan.recreate).toContain("postgis");
  expect(docker.calls().some(({ args }) => args[0] === "run")).toBe(false);
  expect(docker.calls().some(({ args }) => args[0] === "volume")).toBe(false);
  expect(planTemporaries()).toEqual([]);
});

it("plans a service the PostgreSQL major guard holds at the image the current generation pins once the candidate is local", async () => {
  const currentPostgisImage = currentPostgis();
  // Pulled by an earlier plan of the same update, whose apply did not finish.
  const candidatePostgis = nextPostgisMajor("18\n", { pulled: true });
  const plan = await runPlanMode({ rootDir, attempt: planAttempt(candidateOf(nextRelease())) });
  expect(plan.images).toContain(currentPostgisImage);
  expect(plan.images).not.toContain(candidatePostgis);
  expect(plan.recreate).not.toContain("postgis");
  const probe = docker.calls().find(({ args }) => args[0] === "run")?.args ?? [];
  expect(probe).toEqual(
    expect.arrayContaining(["--network", "none", "-v", "openmapx_openmapx-pgdata:/data:ro"]),
  );
  expect(planTemporaries()).toEqual([]);
});

it("plans the new major once the volume holds a cluster of it", async () => {
  const candidatePostgis = nextPostgisMajor("18\n19\n", { pulled: true });
  const plan = await runPlanMode({ rootDir, attempt: planAttempt(candidateOf(nextRelease())) });
  expect(plan.images).toContain(candidatePostgis);
  expect(plan.recreate).toContain("postgis");
});

it("a plan render of an unchanged candidate reports only the release-pinned services in recreate", async () => {
  const plan = await runPlanMode({ rootDir, attempt: planAttempt(candidateOf(current)) });
  expect([...plan.recreate].sort()).toEqual([
    "api",
    "data-manager",
    "ops-agent",
    "transitous-runner",
    "web",
  ]);
});

it("treats even an equal hash from another Compose version as unread in the plan", async () => {
  const redis = docker.containers.find((container) => container.serviceId === "redis");
  if (!redis) throw Error("redis is not enabled");
  redis.version = "5.7.1";
  const plan = await runPlanMode({ rootDir, attempt: planAttempt(candidateOf(current)) });
  expect(plan.recreate).toContain("redis");
  expect(plan.recreate).not.toContain("traefik");
});

it("adds a service whose container drifted from the current generation", async () => {
  const redis = docker.containers.find((container) => container.serviceId === "redis");
  if (!redis) throw Error("redis is not enabled");
  redis.hash = "0".repeat(64);
  const plan = await runPlanMode({ rootDir, attempt: planAttempt(candidateOf(current)) });
  expect(plan.recreate).toContain("redis");
});

/** The redis container, whose Compose labels a test changes. */
function redisContainer(): (typeof docker.containers)[number] {
  const redis = docker.containers.find((container) => container.serviceId === "redis");
  if (!redis) throw Error("redis is not enabled");
  return redis;
}

/** A generation's compose file and Compose base under an installation's `infra/docker`. */
function generationPaths(infra: string, revisionId: string) {
  return {
    file: join(
      infra,
      coreServices.CONFIGURATION_GENERATIONS,
      revisionId,
      coreServices.GENERATED_COMPOSE_FILE,
    ),
    workingDir: coreServices.configurationGenerationBasePath(infra, revisionId),
  };
}

const PRUNED = `cfg1_${"P".repeat(43)}`;

it("adds a service whose container's drift cannot be read, as apply does", async () => {
  // A generation of this installation that is no longer retained.
  Object.assign(redisContainer(), generationPaths(realpathSync(infraDir), PRUNED));
  const plan = await runPlanMode({ rootDir, attempt: planAttempt(candidateOf(current)) });
  expect(plan.recreate).toContain("redis");
});

it("accepts the generation's own directory as the Compose working directory", async () => {
  const redis = redisContainer();
  redis.workingDir = dirname(redis.file);
  const plan = await runPlanMode({ rootDir, attempt: planAttempt(candidateOf(current)) });
  expect(plan.recreate).not.toContain("redis");
});

it("leaves out a one-off container and one Compose does not count as a service's, wherever they come from", async () => {
  const redis = redisContainer();
  const elsewhere = { file: "/elsewhere/docker-compose.yml", workingDir: "/elsewhere" };
  docker.containers.push(
    {
      ...redis,
      ...elsewhere,
      id: createHash("sha256").update("redis-run").digest("hex"),
      labels: { "com.docker.compose.oneoff": "True" },
    },
    {
      ...redis,
      ...elsewhere,
      id: createHash("sha256").update("redis-unmarked").digest("hex"),
      labels: { "com.docker.compose.oneoff": null },
    },
  );
  const plan = await runPlanMode({ rootDir, attempt: planAttempt(candidateOf(current)) });
  expect(plan.recreate).not.toContain("redis");
});

it.each<[string, (redis: (typeof docker.containers)[number]) => void]>([
  [
    "another installation's copy of the current generation",
    (redis) => {
      Object.assign(
        redis,
        generationPaths("/srv/other/infra/docker", basename(dirname(redis.file))),
      );
    },
  ],
  [
    "this installation's generation reached through a link",
    (redis) => {
      const link = join(temporaryRoot, "installation-link");
      symlinkSync(realpathSync(infraDir), link);
      Object.assign(redis, generationPaths(link, basename(dirname(redis.file))));
    },
  ],
  [
    "the movable current pointer",
    (redis) => {
      redis.file = coreServices.currentConfigurationFile(
        realpathSync(infraDir),
        coreServices.GENERATED_COMPOSE_FILE,
      );
      redis.workingDir = dirname(redis.file);
    },
  ],
  [
    "a second compose file",
    (redis) => {
      redis.file = `${redis.file},${join(realpathSync(infraDir), "docker-compose.override.yml")}`;
    },
  ],
  [
    "a foreign working directory",
    (redis) => {
      redis.workingDir = "/tmp";
    },
  ],
  [
    "another generation's Compose base",
    (redis) => {
      redis.workingDir = generationPaths(realpathSync(infraDir), PRUNED).workingDir;
    },
  ],
  [
    "no working directory",
    (redis) => {
      redis.labels = { "com.docker.compose.project.working_dir": null };
    },
  ],
  [
    "an invalid service name",
    (redis) => {
      redis.labels = { "com.docker.compose.service": "Redis!" };
    },
  ],
])("refuses to plan beside a service container from %s", async (_name, claim) => {
  claim(redisContainer());
  const attempt = planAttempt(candidateOf(current));
  await expect(runPlanMode({ rootDir, attempt })).rejects.toThrow(
    /was not created from this installation's configuration/,
  );
  const written = join(
    coreServices.releasePlanDirectory(infraDir, attempt.to.manifestDigest),
    "plan.json",
  );
  expect(existsSync(written)).toBe(false);
  expect(planTemporaries()).toEqual([]);
});

it("refuses a container list outside the stack's project or naming a container twice", async () => {
  const attempt = planAttempt(candidateOf(current));
  redisContainer().labels = { "com.docker.compose.project": "other" };
  await expect(runPlanMode({ rootDir, attempt })).rejects.toThrow(/^Unreadable container list/);
  redisContainer().labels = undefined;
  docker.containers.push(redisContainer());
  await expect(runPlanMode({ rootDir, attempt })).rejects.toThrow(/^Unreadable container list/);
});

it("renders the selection .env pins, never the helper's own environment", async () => {
  coreServices.writeServiceSelectionFile(infraDir, [
    ...coreServices.DEFAULT_SELECTED_SERVICE_IDS,
    "martin",
  ]);
  const attempt = planAttempt(candidateOf(current));
  expect((await runPlanMode({ rootDir, attempt })).recreate).toContain("martin");
  writeFileSync(
    join(infraDir, ".env"),
    `DOMAIN=maps.example.org\n${coreServices.SERVICE_SELECTION_ENV}=${coreServices.DEFAULT_SELECTED_SERVICE_IDS.join(",")}\n`,
  );
  process.env[coreServices.SERVICE_SELECTION_ENV] = [
    ...coreServices.DEFAULT_SELECTED_SERVICE_IDS,
    "martin",
  ].join(",");
  const plan = await runPlanMode({ rootDir, attempt });
  expect(plan.recreate).not.toContain("martin");
  expect(plan.images.some((reference) => reference.includes("martin"))).toBe(false);
});

it("leaves a service without a digest out of images", async () => {
  editService(rootDir, "redis", (manifest) => {
    manifest.container.image = "busybox";
    manifest.container.tag = "latest";
    delete manifest.container.digest;
  });
  const plan = await runPlanMode({ rootDir, attempt: planAttempt(candidateOf(nextRelease())) });
  expect(plan.images).not.toContain("busybox:latest");
  expect(plan.recreate).toContain("redis");
});

it("renders with the candidate's own definitions, not the installed agent's", async () => {
  editService(rootDir, "redis", (manifest) => {
    manifest.container.memory = "768m";
  });
  const plan = await runPlanMode({ rootDir, attempt: planAttempt(candidateOf(current)) });
  expect(plan.recreate).toContain("redis");
  expect(plan.recreate).not.toContain("traefik");
});

it("hashes both compose files with one project directory and the deployment's environment", async () => {
  await runPlanMode({ rootDir, attempt: planAttempt(candidateOf(current)) });
  const planHashes = docker
    .calls()
    .filter(({ args }) => args.includes("--hash") && args.includes(join(infraDir, ".env")))
    .filter(({ args }) =>
      args.includes(join(infraDir, coreServices.PLAN_COMPOSE_PROJECT_DIRECTORY)),
    );
  expect(planHashes).toHaveLength(2);
  const [first, second] = planHashes.map(({ args }) => args.slice(0, args.indexOf("-f")));
  expect(first).toEqual(second);
});

it("exits 2 for a missing attempt file and for an attempt of version 2, writing nothing", async () => {
  expect(
    await runReleaseHelper({
      OPENMAPX_ROOT_DIR: rootDir,
      OPENMAPX_RELEASE_HELPER_ATTEMPT: join(rootDir, "nope", "attempt.json"),
    }),
  ).toBe(2);
  const unsupported = attemptFile({ version: 2 });
  expect(
    await runReleaseHelper({
      OPENMAPX_ROOT_DIR: rootDir,
      OPENMAPX_RELEASE_HELPER_ATTEMPT: unsupported,
    }),
  ).toBe(2);
  expect(existsSync(join(dirname(unsupported), "plan.json"))).toBe(false);
  expect(docker.calls()).toEqual([]);
});

it("the helper's Docker calls see DOCKER_CONFIG=/tmp/docker", async () => {
  delete process.env.DOCKER_CONFIG;
  const env = planEnv();
  expect(await runReleaseHelper(env)).toBe(0);
  expect(docker.calls()[0]?.env).toMatchObject({ DOCKER_CONFIG: "/tmp/docker", HOME: "/tmp" });
  expect(existsSync(join(dirname(env.OPENMAPX_RELEASE_HELPER_ATTEMPT), "plan.json"))).toBe(true);
});

it("exits 1 and names the failure when the plan cannot be made", async () => {
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  editService(rootDir, "redis", (manifest) => {
    manifest.container = "broken" as never;
  });
  const env = planEnv();
  expect(await runReleaseHelper(env)).toBe(1);
  expect(String(stderr.mock.calls.at(-1)?.[0])).toMatch(/^release_helper_failed: /);
  expect(existsSync(join(dirname(env.OPENMAPX_RELEASE_HELPER_ATTEMPT), "plan.json"))).toBe(false);
  stderr.mockRestore();
});
