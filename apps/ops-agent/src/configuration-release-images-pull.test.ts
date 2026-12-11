import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { itemAt } from "@openmapx/core/item-at";
import {
  CONFIGURATION_RELEASE_IMAGE_NAMES,
  type ConfigurationReleaseDownloads,
} from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configurationReleaseSnapshotSchema } from "../../../packages/core/src/build-artifacts/configuration-release-snapshot";
import { releaseProvenance } from "../../../packages/core/src/services/__fixtures__/release-provenance";
import { testExecution } from "./__fixtures__/execution";
import { ownedServiceHost } from "./__fixtures__/owned-service-host";
import { classify } from "./admission";
import {
  installConfigurationReleaseImagesRuntime,
  planPulledRelease,
  pullConfigurationReleaseImages,
} from "./configuration-release-images-pull";
import type { OwnedServiceSnapshot } from "./owned-services";
import { RELEASE_PLAN_TIMEOUT_MS } from "./release-helper-plan";
import { createUnavailableRuntime } from "./runtime";

const downloads: ConfigurationReleaseDownloads = {
  version: 1,
  platform: "linux/amd64",
  declaredBytes: CONFIGURATION_RELEASE_IMAGE_NAMES.length,
  images: CONFIGURATION_RELEASE_IMAGE_NAMES.map((image) => ({
    image,
    reference: `ghcr.io/openmapx/${image}@sha256:${"a".repeat(64)}`,
    platformManifestDigest: `sha256:${"b".repeat(64)}`,
    configDigest: `sha256:${"c".repeat(64)}`,
    declaredBytes: 1,
  })),
};
const imageId = (reference: string) => `sha256:${reference.length.toString(16).padStart(64, "d")}`;

/** A Docker host whose local images are exactly the references in `local`. */
function host(local: Set<string>, registryDown = false) {
  const pulled: string[] = [];
  const execFile = vi.fn(async (_file: string, args: readonly string[]) => {
    if (args[0] === "image" && args[1] === "inspect") {
      const reference = itemAt(args, 4);
      if (!local.has(reference)) throw Error("No such image");
      return {
        stdout: JSON.stringify({
          Id: imageId(reference),
          RepoDigests: [reference],
          Os: "linux",
          Architecture: "amd64",
        }),
        stderr: "",
      };
    }
    if (args[0] === "image" && args[1] === "pull") {
      if (registryDown)
        throw Object.assign(Error("Docker pull failed"), { stderr: "registry unavailable" });
      expect(args.slice(2, 4)).toEqual(["--platform", "linux/amd64"]);
      const reference = itemAt(args, 4);
      pulled.push(reference);
      local.add(reference);
      return { stdout: "", stderr: "" };
    }
    throw Error(`Unexpected Docker call: ${args.join(" ")}`);
  });
  return { execFile, pulled };
}
const run = (docker: ReturnType<typeof host>) =>
  pullConfigurationReleaseImages({
    downloads,
    execFile: docker.execFile,
    signal: new AbortController().signal,
  });

it("pulls only the images that are not already present and returns every Docker ID", async () => {
  const present = downloads.images.slice(0, 3).map((value) => value.reference),
    docker = host(new Set(present));

  const result = await run(docker);

  expect(docker.pulled).toEqual(downloads.images.slice(3).map((value) => value.reference));
  expect(result.images).toEqual(
    downloads.images.map((value) => ({
      image: value.image,
      imageId: imageId(value.reference),
    })),
  );
});

it("pulls nothing when every image is already present with its pinned digest", async () => {
  const docker = host(new Set(downloads.images.map((value) => value.reference)));

  await run(docker);

  expect(docker.pulled).toEqual([]);
});

it("fails on a registry outage without reporting a partial set as pulled", async () => {
  const docker = host(new Set(), true);

  await expect(run(docker)).rejects.toThrow("registry unavailable");

  expect(docker.pulled).toEqual([]);
  expect(docker.execFile.mock.calls.filter(([, args]) => args[1] === "pull")).toHaveLength(1);
});

it("fails when a pulled image still does not match its pin", async () => {
  const docker = host(new Set());
  docker.execFile.mockImplementation(async (_file, args) => {
    if (args[1] === "inspect") throw Error("No such image");
    return { stdout: "", stderr: "" };
  });

  await expect(run(docker)).rejects.toThrow();
});

it("stops before any effect when the operation is already canceled", async () => {
  const docker = host(new Set()),
    controller = new AbortController();
  controller.abort();

  await expect(
    pullConfigurationReleaseImages({
      downloads,
      execFile: docker.execFile,
      signal: controller.signal,
    }),
  ).rejects.toThrow();

  expect(docker.execFile).not.toHaveBeenCalled();
});

const tempRoots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("refuses an older candidate before pulling", async () => {
  vi.stubEnv("OPENMAPX_RELEASE", "stable");
  const infraDir = mkdtempSync(join(tmpdir(), "openmapx-pull-refuse-"));
  tempRoots.push(infraDir);
  const makeRelease = (version: string, digit: string, sourceSequence: number) =>
    services.parseReleaseManifest(
      JSON.stringify({
        schemaVersion: 1,
        release: `v${version}`,
        images: Object.fromEntries(
          services.RELEASE_IMAGE_NAMES.map((name) => [
            name,
            `ghcr.io/openmapx/${name}@sha256:${digit.repeat(64)}`,
          ]),
        ),
        ...releaseProvenance(),
        sourceSequence,
        product: { version },
      }),
    );
  await services.commitConfigurationGeneration({
    infraDir,
    services: [],
    input: {
      domain: "localhost",
      selectedRoots: [],
      serviceConfigs: [],
      integrationConfigs: [],
      serviceSecrets: [],
    },
    release: makeRelease("1.2.0", "2", 12),
  });
  const olderCached = services.cacheReleaseManifest(infraDir, makeRelease("1.1.0", "1", 11), {
    ociDigest: `sha256:${"c".repeat(64)}`,
  });
  const docker = host(new Set());
  const runtime = createUnavailableRuntime();
  installConfigurationReleaseImagesRuntime(runtime, {
    infraDir,
    rootDir: join(infraDir, "..", ".."),
    execFile: docker.execFile,
    ownedServices: { inspectOwnedServices: async () => [] },
  });
  const pull = runtime["release.images.pull"];
  const refused = await pull(
    {
      kind: "release.images.pull",
      releaseId: "v1.1.0",
      manifestDigest: olderCached.manifestDigest,
    },
    {
      execution: {
        operationId: "job1_refused",
        operationKey: "opk1_refused",
        kind: "release.images.pull",
        resourceId: "release",
        admittedAt: Date.now(),
        deadlineAt: Date.now() + 60_000,
      },
      signal: new AbortController().signal,
      emitLog: vi.fn(),
      claim: {} as never,
    } as never,
  ).catch((error: unknown) => error);
  expect(refused).toMatchObject({ errorClass: "release_refused" });
  expect(classify(refused)).toEqual({ errorClass: "release_refused", statusCode: 409 });
  expect(docker.pulled).toEqual([]);
  expect(docker.execFile).not.toHaveBeenCalled();
});

describe("planning the update with the candidate's release helper", () => {
  const manifest = services.parseReleaseManifest(
    JSON.stringify({
      schemaVersion: 1,
      release: "v1.3.0",
      images: Object.fromEntries(downloads.images.map((entry) => [entry.image, entry.reference])),
      ...releaseProvenance(),
      product: { version: "1.3.0" },
    }),
    "ghcr.io/openmapx",
  );
  const canonicalManifest = services.canonicalReleaseManifest(manifest);
  const release = configurationReleaseSnapshotSchema.parse({
    version: 1,
    releaseId: "v1.3.0",
    manifestDigest: services.releaseManifestDigest(manifest),
    imagePrefix: "ghcr.io/openmapx",
    canonicalManifest,
    serviceImages: services.releaseServiceImages(manifest),
    downloads,
  });
  const helperImageId = `sha256:${"4".repeat(64)}`;
  const agentId = "5".repeat(64);
  const oneOffId = "9".repeat(64);
  const agentImageId = `sha256:${"3".repeat(64)}`;
  /** The agent's container as the owned-service inventory verified it. */
  const ownedAgent = (containerId = agentId): OwnedServiceSnapshot => ({
    serviceId: "ops-agent",
    containerId,
    state: "running",
    configHash: null,
    provenance: {
      project: services.STACK_PROJECT,
      composeWorkingDirectory: "/srv/openmapx/infra/docker/configuration/generations/cfg1_x",
      composeConfigFiles: [
        "/srv/openmapx/infra/docker/configuration/generations/cfg1_x/docker-compose.generated.yml",
      ],
      imageId: agentImageId,
    },
  });
  const postgisNext = `ghcr.io/baosystems/postgis:18-3.7@sha256:${"6".repeat(64)}`;

  /** A host running the agent, whose candidate helper behaves as `helper` says. */
  function planningHost(
    rootDir: string,
    helper: {
      label?: string;
      plan?: { images: string[]; recreate: string[] };
      exitCode?: number;
      stderr?: string;
      neverExits?: boolean;
      /** Exactly what `docker container wait` prints. */
      waitOutput?: string;
      /** A running `compose run ops-agent` container with the same Compose labels. */
      oneOff?: boolean;
    },
  ) {
    const infraDir = join(rootDir, "infra", "docker");
    const state = join(infraDir, "state");
    const local = new Set<string>();
    const calls: string[][] = [];
    const execFile = vi.fn(
      async (_file: string, args: readonly string[], options: { signal: AbortSignal }) => {
        calls.push([...args]);
        const [group, action] = args;
        if (group === "image" && action === "inspect") {
          const format = itemAt(args, 3);
          if (format.includes("openmapx.release-helper.versions"))
            return { stdout: `${helper.label ?? "1"}\n`, stderr: "" };
          const reference = itemAt(args, 4);
          if (!local.has(reference)) throw Error("No such image");
          return { stdout: `${imageId(reference)}\n`, stderr: "" };
        }
        if (group === "image" && action === "pull") {
          local.add(itemAt(args, 4));
          return { stdout: "", stderr: "" };
        }
        if (group === "container" && action === "ls") {
          const serviceOnly = args.includes("label=com.docker.compose.oneoff=False");
          return {
            stdout: helper.oneOff && !serviceOnly ? `${agentId}\n${oneOffId}\n` : `${agentId}\n`,
            stderr: "",
          };
        }
        if (group === "container" && action === "inspect") {
          if (args.at(-1) !== agentId) throw Error(`Unexpected container: ${args.at(-1)}`);
          const format = itemAt(args, 3);
          const answers: Record<string, unknown> = {
            "{{.Image}}": `sha256:${"3".repeat(64)}`,
            "{{.Config.User}}": "1000:1000",
            "{{json .HostConfig.GroupAdd}}": ["999"],
            "{{json .Mounts}}": [
              {
                Type: "bind",
                Source: "/var/run/docker.sock",
                Destination: "/var/run/docker.sock",
                RW: true,
              },
              { Type: "bind", Source: infraDir, Destination: infraDir, RW: false },
              { Type: "bind", Source: state, Destination: state, RW: true },
            ],
          };
          const answer = answers[format];
          return {
            stdout: typeof answer === "string" ? `${answer}\n` : `${JSON.stringify(answer)}\n`,
            stderr: "",
          };
        }
        if (group === "run") {
          const attempt = args
            .find((arg) => arg.startsWith("OPENMAPX_RELEASE_HELPER_ATTEMPT="))
            ?.split("=")[1];
          if (!attempt) throw Error("no attempt");
          if (helper.plan)
            services.writeReleaseRecordAtomically(join(attempt, "..", "plan.json"), {
              version: 1,
              ...helper.plan,
            });
          return { stdout: `${"8".repeat(64)}\n`, stderr: "" };
        }
        if (group === "container" && action === "wait") {
          if (helper.neverExits)
            await new Promise((_, reject) =>
              options.signal.addEventListener("abort", () => reject(Error("aborted")), {
                once: true,
              }),
            );
          return { stdout: helper.waitOutput ?? `${helper.exitCode ?? 0}\n`, stderr: "" };
        }
        if (group === "container" && action === "logs")
          return { stdout: "", stderr: helper.stderr ?? "" };
        if (group === "container" && (action === "stop" || action === "rm"))
          return { stdout: "", stderr: "" };
        throw Error(`Unexpected Docker call: ${args.join(" ")}`);
      },
    );
    return {
      execFile,
      infraDir,
      runs: () => calls.filter((args) => args[0] === "run"),
      pulls: () => calls.filter((args) => args[1] === "pull").map((args) => itemAt(args, 4)),
      calls,
    };
  }

  function planHere(
    helper: Parameters<typeof planningHost>[1],
    options: {
      timeoutMs?: number;
      owned?: OwnedServiceSnapshot[];
      prepare?(infraDir: string): Promise<void>;
    } = {},
  ): { docker: ReturnType<typeof planningHost>; result: Promise<unknown> } {
    const rootDir = mkdtempSync(join(tmpdir(), "openmapx-plan-"));
    tempRoots.push(rootDir);
    const docker = planningHost(rootDir, helper);
    const { timeoutMs } = options;
    return {
      docker,
      result: (async () => {
        await options.prepare?.(docker.infraDir);
        return planPulledRelease({
          infraDir: docker.infraDir,
          rootDir,
          release,
          images: [{ image: "ops-agent", imageId: helperImageId }],
          execFile: docker.execFile as never,
          ownedServices: { inspectOwnedServices: async () => options.owned ?? [ownedAgent()] },
          signal: new AbortController().signal,
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
        });
      })(),
    };
  }

  it("refuses a candidate whose helper speaks no common interface version, before any plan", async () => {
    const { docker, result } = planHere({ label: "2" });
    const refused = await result.catch((error: unknown) => error);
    expect(refused).toMatchObject({
      errorClass: "release_refused",
      refusal: { code: "helper_interface" },
    });
    expect(classify(refused)).toEqual({ errorClass: "release_refused", statusCode: 409 });
    expect(docker.runs()).toEqual([]);
  });

  it("refuses with the helper-interface message naming both releases whenever one is applied", async () => {
    // The applied release is the candidate itself, so no other refusal applies to it.
    const { docker, result } = planHere(
      { label: "2" },
      {
        prepare: async (infraDir) => {
          await services.commitConfigurationGeneration({
            infraDir,
            services: [],
            input: {
              domain: "localhost",
              selectedRoots: [],
              serviceConfigs: [],
              integrationConfigs: [],
              serviceSecrets: [],
            },
            release: manifest,
          });
        },
      },
    );
    await expect(result).rejects.toMatchObject({
      refusal: {
        code: "helper_interface",
        message: "1.3.0 cannot be applied by 1.3.0's updater. Update to a later release first.",
      },
    });
    expect(docker.runs()).toEqual([]);
  });

  it("finds the agent's own service container and ignores a one-off container with its labels", async () => {
    const { docker, result } = planHere({ oneOff: true, plan: { images: [], recreate: [] } });
    await expect(result).resolves.toMatchObject({ recreate: [] });
    const listing = docker.calls.find((args) => args[0] === "container" && args[1] === "ls");
    expect(listing).toContain("label=com.docker.compose.oneoff=False");
    expect(docker.calls.flat()).not.toContain(oneOffId);
  });

  it.each([
    ["the inventory does not vouch for it", []],
    ["the inventory vouches for another container", [ownedAgent(oneOffId)]],
    ["the verified container is not running", [{ ...ownedAgent(), state: "stopped" as const }]],
  ])("does not launch a helper when %s", async (_case, owned) => {
    const { docker, result } = planHere({ plan: { images: [], recreate: [] } }, { owned });
    await expect(result).rejects.toThrow("could not be identified");
    expect(docker.runs()).toEqual([]);
  });

  it.each([
    ["empty", ""],
    ["blank", " \n"],
    ["not a number", "exited\n"],
    ["negative", "-1\n"],
  ])("fails when the helper's exit code is %s", async (_case, waitOutput) => {
    const { docker, result } = planHere({ waitOutput, plan: { images: [], recreate: [] } });
    await expect(result).rejects.toThrow("exit unknown");
    expect(docker.calls.some((args) => args[0] === "container" && args[1] === "rm")).toBe(true);
  });

  it("returns the plan and pulls the images it names that are missing", async () => {
    const { docker, result } = planHere({
      plan: { images: [postgisNext], recreate: ["postgis", "api", "ops-agent"] },
    });
    await expect(result).resolves.toMatchObject({
      images: [postgisNext],
      recreate: ["postgis", "api", "ops-agent"],
    });
    expect(docker.pulls()).toContain(postgisNext);
    const [run] = docker.runs();
    expect(run).toContain("--pull=never");
    expect(run).toContain(helperImageId);
    const attempt = JSON.parse(
      readFileSync(
        join(
          services.releasePlanDirectory(docker.infraDir, release.manifestDigest),
          "attempt.json",
        ),
        "utf8",
      ),
    );
    expect(attempt).toMatchObject({
      version: 1,
      mode: "plan",
      to: { releaseId: "v1.3.0", helperImageId, manifest: canonicalManifest },
    });
    const removed = docker.calls.findIndex((args) => args[0] === "container" && args[1] === "rm");
    expect(removed).toBeGreaterThan(0);
    expect(removed).toBeLessThan(docker.calls.findIndex((args) => args[1] === "pull"));
  });

  it("fails with the helper's last stderr line on a non-zero exit and removes it", async () => {
    const { docker, result } = planHere({
      exitCode: 1,
      stderr: "starting\nrelease_helper_failed: render refused\n",
    });
    await expect(result).rejects.toThrow("release_helper_failed: render refused");
    expect(docker.calls.some((args) => args[0] === "container" && args[1] === "rm")).toBe(true);
    expect(docker.pulls()).toEqual([]);
  });

  it("stops a plan helper that exceeds its time", async () => {
    const { docker, result } = planHere({ neverExits: true }, { timeoutMs: 50 });
    await expect(result).rejects.toThrow("did not finish its plan");
    expect(docker.calls).toContainEqual(["container", "stop", "-t", "60", expect.any(String)]);
    expect(docker.calls.some((args) => args[0] === "container" && args[1] === "rm")).toBe(true);
  });

  it("gives plan mode ten minutes by default", () => {
    expect(RELEASE_PLAN_TIMEOUT_MS).toBe(600_000);
  });
});

it("pulls and plans a checked release through the production agent on the owned-service host", async () => {
  const ids = ["motis", "ops-agent", "api", "traefik", "postgis", "redis", "data-manager"];
  const host = await ownedServiceHost({
    withCoordinator: true,
    selectedRoots: ids,
    configurationHelperVersion: "1",
    configurationHelperReleaseInventory: true,
    configurationReleaseMetadata: true,
  });
  tempRoots.push(host.cleanupRoot);
  host.setRows(
    ids.map((id, index) => ({
      ...host.row,
      Id: String(index + 1).repeat(64),
      ConfigImage: `example/${id}:1`,
      Labels: { ...host.row.Labels, "com.docker.compose.service": id },
    })),
  );
  vi.stubEnv("OPENMAPX_RELEASE", "main");
  vi.stubEnv("OPENMAPX_RELEASE_MANIFEST_REPOSITORY", "ghcr.io/openmapx/release-manifest");
  const manifest = services.parseReleaseManifest(
    JSON.stringify({
      schemaVersion: 1,
      release: "checked-runtime-release-01",
      images: Object.fromEntries(
        services.RELEASE_IMAGE_NAMES.map((image) => [
          image,
          `ghcr.io/openmapx/${image}@sha256:${"9".repeat(64)}`,
        ]),
      ),
      ...releaseProvenance(),
    }),
  );
  const cached = services.cacheReleaseManifest(host.infraDir, manifest, { ociDigest: null });
  const references = Object.values(manifest.images) as string[];
  host.setUnpulledImages(references);
  host.setImagePullProcess(async (reference) => {
    host.setImageIdentity(reference, `sha256:${"e".repeat(64)}`);
  });
  const pull = host.runtime["release.images.pull"];

  const result = await pull(
    {
      kind: "release.images.pull",
      releaseId: manifest.release,
      manifestDigest: cached.manifestDigest,
    },
    {
      execution: testExecution(),
      signal: new AbortController().signal,
      emitLog: vi.fn(),
      claim: {} as never,
    } as never,
  );

  expect(result.plan).toEqual({
    images: references,
    recreate: ["data-manager", "api", "ops-agent"],
  });
  expect(
    host.calls
      .filter((args) => args[0] === "image" && args[1] === "pull")
      .map((args) => args.at(-1)),
  ).toEqual(references);
  expect(host.calls.filter((args) => args[0] === "run")).toHaveLength(1);
});
