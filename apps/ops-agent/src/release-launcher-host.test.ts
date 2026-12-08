import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { releaseCommitRevisionId } from "@openmapx/core/build-artifacts";
import { services } from "@openmapx/core/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { releaseProvenance } from "../../../packages/core/src/services/__fixtures__/release-provenance";
import { testExecution } from "./__fixtures__/execution";
import { ownedServiceHost } from "./__fixtures__/owned-service-host";
import { readProductionFixtureCompose } from "./__fixtures__/production-compose-config";
import { classify } from "./admission";
import { hostGenerationState } from "./release-launcher";

// The agent reads the fingerprint with `docker compose exec`, outside the
// substituted I/O: here the database is at the releases' migration head.
vi.mock("@openmapx/core/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openmapx/core/server")>();
  const { releaseProvenance: provenance } = await import(
    "../../../packages/core/src/services/__fixtures__/release-provenance"
  );
  const head = provenance().databaseMigrationHead;
  return {
    ...actual,
    services: {
      ...actual.services,
      readDatabaseFingerprint: async () => ({
        newestMigrationAt: head.when,
        extensionMigrations: { count: 0, newestAppliedAt: null },
      }),
    },
  };
});

const UPDATE = "3d0f7c2e-5b8a-4e1f-9c6d-2a7b8e9f0a1b";
const ATTEMPT = "8a2b4c6d-1e3f-4a5b-8c7d-9e0f1a2b3c4d";

/** A manifest whose five images share one digest character and one prefix. */
function release(id: string, digest: string, sourceSequence: number) {
  return services.parseReleaseManifest(
    JSON.stringify({
      schemaVersion: 1,
      release: id,
      images: Object.fromEntries(
        services.RELEASE_IMAGE_NAMES.map((image) => [
          image,
          `ghcr.io/openmapx/${image}@sha256:${digest.repeat(64)}`,
        ]),
      ),
      ...releaseProvenance(),
      sourceSequence,
    }),
  );
}

const cleanup: string[] = [];
afterEach(() => {
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

async function host(runningRelease?: services.ReleaseManifest) {
  const value = await ownedServiceHost({
    withCoordinator: true,
    selectedRoots: ["motis", "ops-agent", "api", "traefik", "postgis", "redis", "data-manager"],
    configurationReleaseMetadata: true,
    configurationHelperReleaseInventory: true,
    ...(runningRelease ? { runningRelease } : {}),
  });
  cleanup.push(value.cleanupRoot);
  return value;
}

describe("the running release the launcher records for an update", () => {
  it("is absent on a host whose generation pins no release, so an update is refused", async () => {
    const unpinned = await host();
    expect(services.currentConfigurationGeneration(unpinned.infraDir)).toBe(
      unpinned.initial.revisionId,
    );
    expect(hostGenerationState(unpinned.infraDir).runningRelease()).toBeNull();
  });

  it("is the release an installed host's generation pins, under that generation", async () => {
    const running = release("installed-release-00", "8", 999);
    const pinned = await host(running);
    expect(hostGenerationState(pinned.infraDir).runningRelease()).toEqual({
      releaseId: "installed-release-00",
      manifestDigest: `sha256:${services.releaseManifestDigest(running)}`,
      ociDigest: null,
      revisionId: pinned.initial.revisionId,
    });
  });

  it("becomes the candidate once a helper commits it under the attempt's revision", async () => {
    const pinned = await host(release("installed-release-00", "8", 999));
    const candidate = release("checked-release-01", "9", 1000);
    const revisionId = releaseCommitRevisionId(UPDATE, ATTEMPT);
    await pinned.commitReleaseGeneration({
      release: candidate,
      revisionId,
      expectedCurrentRevisionId: pinned.initial.revisionId,
      ociDigest: null,
    });
    expect(hostGenerationState(pinned.infraDir).runningRelease()).toMatchObject({
      releaseId: "checked-release-01",
      revisionId,
    });
    // The committed generation runs the candidate's images.
    const pins = services.releaseServiceImages(candidate) as Record<string, string>;
    const compose = readFileSync(
      services.configurationGenerationComposeFile(pinned.infraDir, revisionId),
      "utf8",
    );
    expect(compose).toContain(pins.api);
    expect(compose).not.toContain(`@sha256:${"8".repeat(64)}`);
  });

  it("runs an update attempt's helper, lists it by its label and removes it", async () => {
    const pinned = await host(release("installed-release-00", "8", 999));
    let finish: (code: number) => void = () => {};
    const seen: Record<string, string>[] = [];
    pinned.setReleaseHelperProcess(
      (env) =>
        new Promise((resolve) => {
          seen.push(env);
          finish = resolve;
        }),
    );
    const attemptFile = join(
      services.releaseUpdateDirectory(pinned.infraDir, UPDATE),
      "attempt-1.json",
    );
    services.writeReleaseRecordAtomically(attemptFile, {
      version: 1,
      updateId: UPDATE,
      attemptId: ATTEMPT,
      mode: "apply",
      leaseId: ATTEMPT,
      leaseChild: UPDATE,
      deadlineAt: new Date(Date.now() + 3_600_000).toISOString(),
      launchedBy: "ops-agent",
      launcherContainerId: null,
    });
    const options = { signal: AbortSignal.timeout(5000), timeout: 5000, maxBuffer: 1 << 20 };
    const name = `openmapx-release-helper-${ATTEMPT}`;
    const started = await pinned.execFile(
      "docker",
      [
        "run",
        "--detach",
        "--name",
        name,
        "--label",
        `openmapx.release-helper=${ATTEMPT}`,
        "--env",
        `OPENMAPX_RELEASE_HELPER_ATTEMPT=${attemptFile}`,
        "image",
      ],
      options,
    );
    expect(started.stdout).toMatch(/^[a-f0-9]{64}$/);
    expect(seen).toEqual([{ OPENMAPX_RELEASE_HELPER_ATTEMPT: attemptFile }]);
    const list = (format: string, filter = "label=openmapx.release-helper") =>
      pinned.execFile(
        "docker",
        ["container", "ls", "--all", "--no-trunc", "--filter", filter, "--format", format],
        options,
      );
    expect((await list('{{.Label "openmapx.release-helper"}} {{.State}}')).stdout).toBe(
      `${ATTEMPT} running\n`,
    );
    finish(0);
    await new Promise((resolve) => setImmediate(resolve));
    expect(
      (await list("{{.ID}} {{.State}}", `label=openmapx.release-helper=${ATTEMPT}`)).stdout,
    ).toBe(`${started.stdout} exited\n`);
    await pinned.execFile("docker", ["rm", name], options);
    expect(pinned.releaseHelperContainers()).toEqual([]);
  });
});

describe("pulling and planning a newer release on a host that runs a pinned one", () => {
  const ids = ["motis", "ops-agent", "api", "traefik", "postgis", "redis", "data-manager"];

  async function pinnedHost(configImage: (id: string, served: string) => string) {
    const value = await ownedServiceHost({
      withCoordinator: true,
      selectedRoots: ids,
      runningRelease: release("installed-release-00", "8", 999),
      configurationHelperVersion: "1",
      configurationHelperReleaseInventory: true,
      configurationReleaseMetadata: true,
      // The owned-service inventory reads the generation's own compose file,
      // so a release's pins reach the images it compares containers with.
      composeConfigIO: async (_file, args) => ({
        stdout: JSON.stringify(readProductionFixtureCompose(args)),
        stderr: "",
      }),
    });
    cleanup.push(value.cleanupRoot);
    value.setRows(
      ids.map((id, index) => ({
        ...value.row,
        Id: String(index + 1).repeat(64),
        ConfigImage: configImage(id, value.serviceImage(id)),
        Labels: { ...value.row.Labels, "com.docker.compose.service": id },
      })),
    );
    vi.stubEnv("OPENMAPX_RELEASE", "main");
    vi.stubEnv("OPENMAPX_RELEASE_MANIFEST_REPOSITORY", "ghcr.io/openmapx/release-manifest");
    const candidate = release("checked-release-01", "9", 1000);
    const cached = services.cacheReleaseManifest(value.infraDir, candidate, { ociDigest: null });
    const references = Object.values(candidate.images) as string[];
    value.setUnpulledImages(references);
    value.setImagePullProcess(async (reference) => {
      value.setImageIdentity(reference, `sha256:${"e".repeat(64)}`);
    });
    const pull = () =>
      value.runtime["release.images.pull"](
        {
          kind: "release.images.pull",
          releaseId: candidate.release,
          manifestDigest: cached.manifestDigest,
        },
        {
          execution: testExecution(),
          signal: new AbortController().signal,
          emitLog: vi.fn(),
          claim: {} as never,
        } as never,
      );
    return { host: value, pull, references };
  }
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("serves the release-pinned services with the running release's images", async () => {
    const { host } = await pinnedHost((_id, served) => served);
    const pins = services.releaseServiceImages(release("installed-release-00", "8", 999));
    expect(host.serviceImage("ops-agent")).toBe(pins["ops-agent"]);
    expect(host.serviceImage("api")).toBe(pins.api);
    expect(host.serviceImage("motis")).toBe("example/motis:1");
  });

  it("cannot identify the agent's own container when it runs the manifest's own tag", async () => {
    const { pull } = await pinnedHost((id) => `example/${id}:1`);
    const failure = await pull().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect((failure as Error).message).toBe(
      "The running operations agent's container could not be identified",
    );
    expect(classify(failure).errorClass).toBe("runtime");
  });

  it("plans the update once the containers run the images their generation names", async () => {
    const { host, pull, references } = await pinnedHost((_id, served) => served);
    const result = await pull();
    expect(result.plan).toEqual({
      images: references,
      recreate: ["data-manager", "api", "ops-agent"],
    });
    expect(host.calls.filter((args) => args[0] === "run")).toHaveLength(1);
  });
});
