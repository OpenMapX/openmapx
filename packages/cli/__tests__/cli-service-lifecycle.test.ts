import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as control from "@openmapx/core/build-artifacts";
import { services } from "@openmapx/core/server";
import { Command } from "commander";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { heldTargets } from "../../core/src/build-artifacts/__fixtures__/held-targets";
import { releaseProvenance } from "../../core/src/services/__fixtures__/release-provenance";
import { renderComposeForRepo } from "../src/commands/compose";
import { registerServicesCommands } from "../src/commands/services";
import { migrateBeforeApiUpdate } from "../src/lib/api-migrations";
import { dockerComposeStream } from "../src/lib/docker";

// These tests refuse held targets; none waits for a holder to finish.
control.rootLeaseAdmission.waitMs = 250;

// These exercise fsynced cross-process authority/retention stores; concurrent
// package checks can exceed the generic 15s unit budget on this filesystem.
vi.setConfig({ testTimeout: 60000 });

// Named external Docker process edge; real manifests, renderer, files and command entry remain.
vi.mock("@openmapx/core/build-artifacts", async (original) => {
  const actual = await original<typeof import("@openmapx/core/build-artifacts")>();
  return {
    ...actual,
    applyGenerationLinks: vi.fn(actual.applyGenerationLinks),
  };
});
vi.mock("../src/lib/docker", async (original) => ({
  ...(await original<typeof import("../src/lib/docker")>()),
  dockerComposeStream: vi.fn(),
}));
vi.mock("../src/lib/api-migrations", async (original) => ({
  ...(await original<typeof import("../src/lib/api-migrations")>()),
  migrateBeforeApiUpdate: vi.fn(),
}));
// The registry edge of image acquisition; its Docker calls are image-acquisition.test.ts's.
const images = vi.hoisted(() => ({
  pull: vi.fn<(ids: readonly string[] | "all") => Promise<string[]>>(),
  ensure:
    vi.fn<(ids: readonly string[], options: { withDependencies: boolean }) => Promise<unknown>>(),
}));
vi.mock("../src/lib/image-acquisition", async (original) => ({
  ...(await original<typeof import("../src/lib/image-acquisition")>()),
  pullComposeImages: images.pull,
  ensureComposeImages: images.ensure,
}));
const pulls = () => images.pull.mock.calls.map(([ids]) => ids);
const ensured = () =>
  images.ensure.mock.calls.map(([ids, options]) => [ids, options.withDependencies]);
const pullRefused = () =>
  new services.ImagePullError(
    "fixture/alpha:1",
    "host",
    "The image fixture/alpha:1 could not be pulled: manifest unknown",
  );
let root: string;
let seed: string;
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "openmapx-owned-lifecycle-"));
  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: []\n");
  mkdirSync(join(root, "infra/docker"), { recursive: true });
  for (const id of ["alpha", "beta"]) {
    const directory = join(root, "services", id);
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      join(directory, "service.json"),
      JSON.stringify({
        id,
        name: id,
        version: "1.0.0",
        quality: "built-in",
        container: { image: `fixture/${id}`, tag: "1" },
      }),
    );
  }
  for (const [key, value] of Object.entries({
    OPENMAPX_ROOT_DIR: root,
    OPENMAPX_RELEASE: "local",
    DOMAIN: "example.test",
    POSTGRES_PASSWORD: "p".repeat(24),
    BETTER_AUTH_SECRET: "a".repeat(32),
  }))
    vi.stubEnv(key, value);
  vi.stubEnv("OPENMAPX_ENABLED_SERVICES", "");
  services.writeServiceSelectionFile(join(root, "infra/docker"), ["alpha", "beta"]);
  seed = (await renderComposeForRepo({ rootDir: root, domain: "example.test" })).revisionId;
  vi.mocked(dockerComposeStream).mockReset().mockResolvedValue(0);
  vi.mocked(migrateBeforeApiUpdate).mockReset().mockResolvedValue(0);
  images.pull.mockReset().mockResolvedValue([]);
  images.ensure.mockReset().mockResolvedValue({ pulled: [] });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(process, "exit").mockImplementation((code) => {
    throw Error(`exit:${code}`);
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  if (root) rmSync(root, { recursive: true, force: true });
});
function expectConfigurationWriterFree() {
  expect(existsSync(join(root, "infra/docker/state/host/configuration/writer.lock"))).toBe(false);
}
async function commitCompetingGeneration() {
  services.writeServiceSelectionFile(join(root, "infra/docker"), ["alpha"]);
  return (await renderComposeForRepo({ rootDir: root, domain: "example.test" })).revisionId;
}
function command(action: "start" | "update", args: string[] = [], target = "alpha") {
  const program = new Command();
  registerServicesCommands(program);
  return program
    .parseAsync(["services", action, target, ...args], { from: "user" })
    .catch((error) => {
      if (String(error).includes("exit:0")) throw error;
      throw Error(
        `${String(error)}; command diagnostics: ${JSON.stringify(vi.mocked(console.error).mock.calls)}`,
      );
    });
}
function lifecycleEnvelope(name: string) {
  return JSON.parse(readFileSync(join(root, "infra/docker/state/host/lifecycle", name), "utf8"));
}
function lifecycleOperationKeys() {
  return readdirSync(join(root, "infra/docker/state/host/lifecycle")).map((name) =>
    name.replace(/\.json$/, ""),
  );
}
function retainedReceipts() {
  const dataRoot = join(root, "infra/docker/data");
  return Promise.all(
    lifecycleOperationKeys().map((key) =>
      services.readServiceLifecycleReceipt({
        dataRoot,
        execution: lifecycleEnvelope(`${key}.json`).seed.execution,
      }),
    ),
  );
}
async function retainedReceipt() {
  const receipts = await retainedReceipts();
  expect(receipts).toHaveLength(1);
  const [receipt] = receipts;
  assert.isDefined(receipt);
  return receipt;
}
function firstEnvelopeName(directory: string): string {
  const [name] = readdirSync(directory);
  assert.isDefined(name, `no lifecycle envelope in ${directory}`);
  return name;
}
function targetLocks() {
  return heldTargets(join(root, "infra/docker"));
}
/**
 * A selection whose rendered hardlink plan has one entry. With `data`, the
 * producer's directory exists, so a Start issues a child to data-manager.
 */
async function renderWithHardlinkPlan({ data = true } = {}) {
  if (data) mkdirSync(join(root, "infra/docker/data/fixture"), { recursive: true });
  const edit = (id: string, change: (manifest: Record<string, unknown>) => void) => {
    const path = join(root, "services", id, "service.json"),
      manifest = JSON.parse(readFileSync(path, "utf8"));
    change(manifest);
    writeFileSync(path, JSON.stringify(manifest));
  };
  edit("alpha", (manifest) => {
    manifest.produces = [{ type: "fixture-data", sourceDir: "data/fixture" }];
  });
  edit("beta", (manifest) => {
    manifest.consumes = [
      { type: "fixture-data", mountAt: "/data", readOnly: true, required: false },
    ];
  });
  await renderComposeForRepo({ rootDir: root, domain: "example.test" });
}
/** Reports data-manager as ready and refuses everything else, so an issued child never completes. */
async function unreachableHardlinkExecutor() {
  const server: Server = createServer((request, response) => {
    const ready = request.method === "GET" && request.url?.endsWith("/status");
    response.writeHead(ready ? 200 : 503, { "content-type": "application/json" });
    response.end(
      JSON.stringify(
        ready
          ? { ok: true, status: "ready", phase: "complete", uptime: 1, dataDir: "/data" }
          : { error: "unavailable" },
      ),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Fixture server has no port");
  vi.stubEnv("DATA_MANAGER_URL", `http://127.0.0.1:${address.port}`);
  return () => new Promise((resolve) => server.close(resolve));
}
describe("actual CLI service lifecycle preparation", () => {
  it.each(["data-manager", "alpha"])(
    "refuses ordinary CLI Update of %s when it would recreate the coordinator",
    async (target) => {
      const directory = join(root, "services/data-manager");
      mkdirSync(directory, { recursive: true });
      writeFileSync(
        join(directory, "service.json"),
        JSON.stringify({
          id: "data-manager",
          name: "data-manager",
          version: "1.0.0",
          quality: "built-in",
          container: { image: "fixture/data-manager", tag: "1" },
        }),
      );
      if (target === "alpha") {
        const path = join(root, "services/alpha/service.json"),
          manifest = JSON.parse(readFileSync(path, "utf8"));
        manifest.container.dependsOn = [{ service: "data-manager" }];
        writeFileSync(path, JSON.stringify(manifest));
      }
      services.writeServiceSelectionFile(join(root, "infra/docker"), [
        "alpha",
        "beta",
        "data-manager",
      ]);
      seed = (await renderComposeForRepo({ rootDir: root, domain: "example.test" })).revisionId;
      const program = new Command();
      registerServicesCommands(program);
      await expect(
        program.parseAsync(["services", "update", target], { from: "user" }),
      ).rejects.toThrow("exit:1");
      expect(vi.mocked(dockerComposeStream).mock.calls).toHaveLength(0);
      expect(services.currentConfigurationGeneration(join(root, "infra/docker"))).toBe(seed);
    },
  );
  it("does not hold the configuration writer while docker compose runs for Start", async () => {
    vi.mocked(dockerComposeStream).mockImplementation(async () => {
      expectConfigurationWriterFree();
      return 0;
    });
    await expect(command("start")).rejects.toThrow("exit:0");
    expect(dockerComposeStream).toHaveBeenCalledTimes(1);
  });
  it("does not hold the configuration writer across Update pull, migration and recreation", async () => {
    const directory = join(root, "services/api");
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      join(directory, "service.json"),
      JSON.stringify({
        id: "api",
        name: "api",
        version: "1.0.0",
        quality: "built-in",
        container: {
          image: "fixture/api",
          tag: "1",
          dependsOn: [{ service: "alpha", condition: "service_started" }],
        },
      }),
    );
    services.writeServiceSelectionFile(join(root, "infra/docker"), ["alpha", "api", "beta"]);
    await renderComposeForRepo({ rootDir: root, domain: "example.test" });
    const order: string[][] = [];
    vi.mocked(dockerComposeStream).mockImplementation(async (args) => {
      expectConfigurationWriterFree();
      order.push([...args]);
      return 0;
    });
    vi.mocked(migrateBeforeApiUpdate).mockImplementation(async () => {
      expectConfigurationWriterFree();
      order.push(["migrate"]);
      return 0;
    });
    images.pull.mockImplementation(async (ids) => {
      expectConfigurationWriterFree();
      order.push(["pull", ...ids]);
      return [];
    });
    images.ensure.mockImplementation(async (ids) => {
      expectConfigurationWriterFree();
      order.push(["ensure", ...ids]);
      return { pulled: [] };
    });
    await expect(command("update", [], "api")).rejects.toThrow("exit:0");
    // The migration stops the old API, so everything that can fail before it
    // does: the images are present and the dependencies run. Only the new API
    // starts after it, so the old one never runs on the new schema.
    expect(order).toEqual([
      ["pull", "api"],
      ["ensure", "alpha"],
      ["ensure", "api"],
      ["up", "-d", "--no-recreate", "alpha"],
      ["migrate"],
      ["up", "-d", "--force-recreate", "--no-deps", "api"],
    ]);
    expect(await retainedReceipt()).toMatchObject({ phase: "complete", followUp: "complete" });
  });
  it("refuses to commit or recreate when another writer moves the generation during pull", async () => {
    let competing: string | undefined;
    images.pull.mockImplementation(async () => {
      competing = await commitCompetingGeneration();
      return [];
    });
    await expect(command("update")).rejects.toThrow("exit:1");
    expect(pulls()).toEqual([["alpha"]]);
    expect(dockerComposeStream).not.toHaveBeenCalled();
    expect(services.currentConfigurationGeneration(join(root, "infra/docker"))).toBe(competing);
    expect(await retainedReceipt()).toMatchObject({
      phase: "failed",
      finalRevisionId: null,
      commit: "not_committed",
      failure: { reason: "revision_conflict", failedServiceIds: ["alpha"] },
    });
    expect(targetLocks()).toEqual([]);
  });
  it("refuses recreation when the generation moves after its pre-commit checks", async () => {
    let final: string | undefined;
    vi.mocked(dockerComposeStream).mockImplementation(async (args) => {
      if (args[0] !== "up") return 0;
      final = services.currentConfigurationGeneration(join(root, "infra/docker")) ?? undefined;
      await commitCompetingGeneration();
      return 0;
    });
    await expect(command("update")).rejects.toThrow("exit:1");
    const receipt = await retainedReceipt();
    expect(receipt).toMatchObject({
      phase: "failed",
      commit: "final_committed",
      followUp: "unknown",
      finalRevisionId: final,
      failure: { reason: "revision_conflict", failedServiceIds: ["alpha"] },
    });
    expect(services.currentConfigurationGeneration(join(root, "infra/docker"))).not.toBe(final);
    expect(targetLocks()).toEqual([]);
  });
  it("refuses to record Start when the generation moves while compose runs", async () => {
    let competing: string | undefined;
    vi.mocked(dockerComposeStream).mockImplementation(async () => {
      competing = await commitCompetingGeneration();
      return 0;
    });
    await expect(command("start")).rejects.toThrow("exit:1");
    expect(dockerComposeStream).toHaveBeenCalledTimes(1);
    expect(services.currentConfigurationGeneration(join(root, "infra/docker"))).toBe(competing);
    expect(await retainedReceipt()).toMatchObject({
      phase: "failed",
      commit: "final_committed",
      followUp: "unknown",
      failure: { reason: "revision_conflict", failedServiceIds: ["alpha"] },
    });
    expect(targetLocks()).toEqual([]);
  });
  it("holds physical target ownership through target-only Start after full-selection preparation", async () => {
    vi.mocked(dockerComposeStream).mockImplementation(async (args) => {
      expect(args).toEqual(["up", "-d", "--no-deps", "alpha"]);
      expect(targetLocks()).toContain("alpha");
      expect(
        JSON.parse(
          readFileSync(
            services.currentConfigurationFile(
              join(root, "infra/docker"),
              services.SERVICE_SELECTION_FILE,
            ),
            "utf8",
          ),
        ).selected,
      ).toEqual(["alpha", "beta"]);
      return 0;
    });
    await expect(command("start")).rejects.toThrow("exit:0");
    expect(dockerComposeStream).toHaveBeenCalledTimes(1);
    expect(existsSync(join(root, "infra/docker/state/host/configuration/writer.lock"))).toBe(false);
  });
  it("pulls under ownership before committing a full final generation and recreating only the target", async () => {
    const calls: string[][] = [];
    images.pull.mockImplementation(async (ids) => {
      calls.push(["pull", ...ids]);
      expect(targetLocks()).toContain("alpha");
      expect(services.currentConfigurationGeneration(join(root, "infra/docker"))).toBe(seed);
      return [];
    });
    vi.mocked(dockerComposeStream).mockImplementation(async (args) => {
      calls.push([...args]);
      expect(targetLocks()).toContain("alpha");
      expect(services.currentConfigurationGeneration(join(root, "infra/docker"))).not.toBe(seed);
      expect(
        JSON.parse(
          readFileSync(
            services.currentConfigurationFile(
              join(root, "infra/docker"),
              services.SERVICE_SELECTION_FILE,
            ),
            "utf8",
          ),
        ).selected,
      ).toEqual(["alpha", "beta"]);
      return 0;
    });
    await expect(command("update")).rejects.toThrow("exit:0");
    expect(calls).toEqual([
      ["pull", "alpha"],
      ["up", "-d", "--force-recreate", "--no-deps", "alpha"],
    ]);
  });
  it.each([
    [
      "start",
      [
        ["up", "-d", "--no-recreate", "beta"],
        ["up", "-d", "--no-deps", "alpha"],
      ],
    ],
    [
      "update",
      [
        ["up", "-d", "--no-recreate", "beta"],
        ["up", "-d", "--force-recreate", "--no-deps", "alpha"],
      ],
    ],
  ] as const)("starts only the dependencies before the %s of the target", async (action, argv) => {
    images.ensure.mockImplementation(async () => {
      expect(dockerComposeStream).not.toHaveBeenCalled();
      return { pulled: [] };
    });
    writeFileSync(
      join(root, "services/alpha/service.json"),
      JSON.stringify({
        id: "alpha",
        name: "alpha",
        version: "1.0.0",
        quality: "built-in",
        container: {
          image: "fixture/alpha",
          tag: "1",
          dependsOn: [{ service: "beta", condition: "service_started" }],
        },
      }),
    );
    await expect(command(action)).rejects.toThrow("exit:0");
    expect(vi.mocked(dockerComposeStream).mock.calls.map((call) => call[0])).toEqual(argv);
    // An update pulls its target again; both make the dependency's and the target's images present first.
    expect(pulls()).toEqual(action === "update" ? [["alpha"]] : []);
    expect(ensured()).toEqual([
      [["beta"], true],
      [["alpha"], false],
    ]);
  });
  it("applies no-deps only to recreation while retaining the full selected generation", async () => {
    await expect(command("update", ["--no-deps"])).rejects.toThrow("exit:0");
    expect(pulls()).toEqual([["alpha"]]);
    expect(ensured()).toEqual([[["alpha"], false]]);
    expect(vi.mocked(dockerComposeStream).mock.calls.map((call) => call[0])).toEqual([
      ["up", "-d", "--force-recreate", "--no-deps", "alpha"],
    ]);
    const receipt = await retainedReceipt();
    expect(receipt).toMatchObject({
      phase: "complete",
      noDeps: true,
      followUp: "complete",
      commit: "final_committed",
    });
    expect(
      JSON.parse(
        readFileSync(
          services.currentConfigurationFile(
            join(root, "infra/docker"),
            services.SERVICE_SELECTION_FILE,
          ),
          "utf8",
        ),
      ).selected,
    ).toEqual(["alpha", "beta"]);
  });
  it("retains failed pull evidence without committing a final generation or recreating", async () => {
    images.pull.mockRejectedValue(pullRefused());
    await expect(command("update")).rejects.toThrow("exit:1");
    expect(pulls()).toEqual([["alpha"]]);
    expect(dockerComposeStream).not.toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).toContain(
      "Image pull failed; refusing to recreate services: The image fixture/alpha:1 could not be pulled",
    );
    expect(services.currentConfigurationGeneration(join(root, "infra/docker"))).toBe(seed);
    expect(await retainedReceipt()).toMatchObject({
      phase: "failed",
      expectedRevisionId: seed,
      finalRevisionId: null,
      commit: "not_committed",
      followUp: "not_started",
      failure: { reason: "pull", failedServiceIds: ["alpha"] },
    });
  });
  it("refuses recreation when a new release is pinned during pull", async () => {
    const manifest = services.parseReleaseManifest(
      JSON.stringify({
        schemaVersion: 1,
        release: "synthetic-next",
        images: Object.fromEntries(
          services.RELEASE_IMAGE_NAMES.map((name) => [
            name,
            `ghcr.io/openmapx/${name}@sha256:${"a".repeat(64)}`,
          ]),
        ),
        ...releaseProvenance(),
      }),
      "ghcr.io/openmapx",
    );
    const infraDir = join(root, "infra/docker");
    let pinned: string | undefined;
    images.pull.mockImplementation(async () => {
      pinned = (
        await renderComposeForRepo({ rootDir: root, domain: "example.test", release: manifest })
      ).revisionId;
      return [];
    });
    await expect(command("update")).rejects.toThrow("exit:1");
    expect(pulls()).toEqual([["alpha"]]);
    expect(dockerComposeStream).not.toHaveBeenCalled();
    expect(services.currentConfigurationGeneration(infraDir)).toBe(pinned);
    expect(services.readAppliedRelease(infraDir)?.manifest.release).toBe("synthetic-next");
    expect(await retainedReceipt()).toMatchObject({
      phase: "failed",
      finalRevisionId: null,
      commit: "not_committed",
    });
  });
  it("records the signed last phase and releases targets when canceled after pull before generation commit", async () => {
    images.pull.mockImplementation(async (ids) => {
      expect(ids).toEqual(["alpha"]);
      const control = await import("@openmapx/core/build-artifacts"),
        directory = join(root, "infra/docker/state/host/lifecycle"),
        envelope = JSON.parse(readFileSync(join(directory, firstEnvelopeName(directory)), "utf8")),
        installation = control.openControlInstallation({
          infraDir: join(root, "infra/docker"),
          role: "host-cli",
          serviceIds: ["alpha", "beta"],
        });
      try {
        await control.cancelControlExecution(
          await control.restoreAdmittedControlExecution(installation, envelope.seed.execution),
        );
      } finally {
        control.closeControlInstallation(installation);
      }
      return [];
    });
    await expect(command("update")).rejects.toBeInstanceOf(Error);
    expect(pulls()).toEqual([["alpha"]]);
    expect(dockerComposeStream).not.toHaveBeenCalled();
    expect(services.currentConfigurationGeneration(join(root, "infra/docker"))).toBe(seed);
    expect(await retainedReceipt()).toMatchObject({
      phase: "failed",
      finalRevisionId: null,
      commit: "not_committed",
      followUp: "not_started",
      failure: { reason: "pull", failedServiceIds: ["alpha"] },
    });
    expect(targetLocks()).toEqual([]);
    expect(existsSync(join(root, "infra/docker/state/host/configuration/writer.lock"))).toBe(false);
  });
  it("records failure when the execution deadline passes during pull", async () => {
    images.pull.mockImplementation(async () => {
      const directory = join(root, "infra/docker/state/host/lifecycle"),
        envelope = JSON.parse(readFileSync(join(directory, firstEnvelopeName(directory)), "utf8"));
      vi.spyOn(Date, "now").mockReturnValue(envelope.seed.execution.deadlineAt + 1);
      return [];
    });
    await expect(command("update")).rejects.toThrow("exit:1");
    expect(pulls()).toEqual([["alpha"]]);
    expect(dockerComposeStream).not.toHaveBeenCalled();
    expect(await retainedReceipt()).toMatchObject({
      phase: "failed",
      finalRevisionId: null,
      commit: "not_committed",
      followUp: "not_started",
      failure: { reason: "pull", failedServiceIds: ["alpha"] },
    });
  });
  it("keeps the original failure and warns when its receipt cannot be recorded", async () => {
    images.pull.mockImplementation(async () => {
      mkdirSync(join(root, "infra/docker/state/host/configuration/writer.lock"), {
        mode: 0o700,
      });
      throw pullRefused();
    });
    await expect(command("update")).rejects.toThrow("exit:1");
    expect(
      vi.mocked(console.error).mock.calls.some((call) => String(call[0]).includes("not recorded")),
    ).toBe(true);
    expect(await retainedReceipt()).toMatchObject({
      phase: "pins_validated",
      finalRevisionId: null,
    });
    expect(targetLocks()).toEqual(["alpha", "beta"]);
  });
  it("records its signed final revision and releases targets when recreation fails after commit", async () => {
    vi.mocked(dockerComposeStream).mockResolvedValue(9);
    await expect(command("update")).rejects.toThrow("exit:9");
    const receipt = await retainedReceipt();
    expect(receipt).toMatchObject({
      phase: "failed",
      expectedRevisionId: seed,
      commit: "final_committed",
      followUp: "unknown",
      failure: { reason: "recreate", failedServiceIds: ["alpha"] },
    });
    expect(receipt.finalRevisionId).toBe(
      services.currentConfigurationGeneration(join(root, "infra/docker")),
    );
    expect(receipt.finalRevisionId).not.toBe(seed);
    expect(targetLocks()).toEqual([]);
    expect(existsSync(join(root, "infra/docker/state/host/configuration/writer.lock"))).toBe(false);
  });
  it("a failed compose up releases every target and the next start succeeds", async () => {
    vi.mocked(dockerComposeStream).mockResolvedValueOnce(1);
    await expect(command("start")).rejects.toThrow("exit:1");
    expect(await retainedReceipt()).toMatchObject({
      phase: "failed",
      failure: { reason: "recreate", failedServiceIds: ["alpha"] },
    });
    await expect(command("start")).rejects.toThrow("exit:0");
    expect(dockerComposeStream).toHaveBeenCalledTimes(2);
    expect(targetLocks()).toEqual([]);
  });
  it("starts nothing when an image the start needs cannot be pulled", async () => {
    images.ensure.mockRejectedValue(pullRefused());
    await expect(command("start")).rejects.toThrow("exit:1");
    expect(ensured()).toEqual([[["alpha"], false]]);
    expect(dockerComposeStream).not.toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).toContain(
      "The image fixture/alpha:1 could not be pulled",
    );
    expect(await retainedReceipt()).toMatchObject({ phase: "failed" });
    expect(targetLocks()).toEqual([]);
  });
  it("a retry after a partial start converges when some containers are already up", async () => {
    const running = new Set<string>();
    vi.mocked(dockerComposeStream).mockImplementation(async (args) => {
      // Compose leaves running containers alone, so a retry must not ask it to recreate them.
      expect(args.slice(0, 2)).toEqual(["up", "-d"]);
      expect(args).not.toContain("--force-recreate");
      if (running.size === 0) {
        running.add("alpha");
        return 1;
      }
      for (const id of args.slice(2).filter((arg) => !arg.startsWith("-"))) running.add(id);
      return 0;
    });
    await expect(command("start", ["beta"])).rejects.toThrow("exit:1");
    expect([...running]).toEqual(["alpha"]);
    await expect(command("start", ["beta"])).rejects.toThrow("exit:0");
    expect([...running].sort()).toEqual(["alpha", "beta"]);
    expect(vi.mocked(dockerComposeStream).mock.calls.map((call) => call[0])).toEqual([
      ["up", "-d", "--no-deps", "alpha", "beta"],
      ["up", "-d", "--no-deps", "alpha", "beta"],
    ]);
    expect((await retainedReceipts()).map((receipt) => receipt.phase).sort()).toEqual([
      "complete",
      "failed",
    ]);
    expect(targetLocks()).toEqual([]);
  });
  it("starts without data-manager while the hardlink plan has nothing to link", async () => {
    await renderWithHardlinkPlan({ data: false });
    vi.stubEnv("DATA_MANAGER_URL", "http://127.0.0.1:9");
    vi.mocked(control.applyGenerationLinks).mockClear();
    await expect(command("start")).rejects.toThrow("exit:0");
    expect(control.applyGenerationLinks).not.toHaveBeenCalled();
    expect(vi.mocked(dockerComposeStream).mock.calls.map(([args]) => args)).toEqual([
      ["up", "-d", "--no-deps", "alpha"],
    ]);
    expect(await retainedReceipt()).toMatchObject({
      phase: "complete",
      hardlinks: { applied: true, entries: 1, linked: 0, via: "none" },
    });
  });
  it("names Data Manager and its log when it does not become ready", async () => {
    await renderWithHardlinkPlan();
    vi.stubEnv("DATA_MANAGER_URL", "http://127.0.0.1:9");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.stubGlobal("fetch", async () => {
      if (vi.mocked(dockerComposeStream).mock.calls.length) vi.setSystemTime(Date.now() + 31_000);
      throw Error("connect ECONNREFUSED");
    });
    await expect(command("start")).rejects.toThrow("exit:1");
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).toContain(
      "openmapx services logs data-manager",
    );
  });
  it("keeps the lease when data-manager never reports the hardlink outcome", async () => {
    await renderWithHardlinkPlan();
    const stop = await unreachableHardlinkExecutor();
    vi.mocked(control.applyGenerationLinks).mockRejectedValueOnce(
      new control.GenerationLinkUnknown("opk1_unanswered_application"),
    );
    try {
      await expect(command("start")).rejects.toThrow("exit:1");
    } finally {
      await stop();
    }
    expect(dockerComposeStream).not.toHaveBeenCalled();
    expect(targetLocks()).toEqual(["alpha", "beta"]);
    const receipt = await retainedReceipt();
    expect(receipt).toMatchObject({
      phase: "failed",
      commit: "final_committed",
      followUp: "unknown",
      failure: { reason: "hardlinks", failedServiceIds: ["alpha"] },
    });
    const diagnostics = JSON.stringify(vi.mocked(console.error).mock.calls);
    expect(diagnostics).toContain(
      `openmapx control resolve --op ${receipt.execution.operationKey} --as committed|failed`,
    );
    expect(diagnostics).toContain("infra/docker/state/host/lifecycle/");
    expect(diagnostics).not.toContain("recover-update");
  });
  it("releases its targets when Start fails after data-manager applied the hardlink plan", async () => {
    await renderWithHardlinkPlan();
    const stop = await unreachableHardlinkExecutor();
    vi.mocked(control.applyGenerationLinks).mockImplementationOnce(async (options) => {
      // The lifecycle's own lease travels with the plan.
      expect(options.leaseId).toEqual(expect.any(String));
      expect(options.issuer.operationKey).toMatch(/^opk1_/);
      return { applied: true, entries: 1, linked: 1, skipped: 0, pruned: 0, via: "data-manager" };
    });
    vi.mocked(dockerComposeStream).mockResolvedValueOnce(1);
    try {
      await expect(command("start")).rejects.toThrow("exit:1");
    } finally {
      await stop();
    }
    expect(targetLocks()).toEqual([]);
    const receipt = await retainedReceipt();
    expect(receipt).toMatchObject({
      phase: "failed",
      hardlinks: { applied: true },
      failure: { reason: "recreate", failedServiceIds: ["alpha"] },
    });
    const diagnostics = JSON.stringify(vi.mocked(console.error).mock.calls);
    expect(diagnostics).not.toContain(`Operation ${receipt.execution.operationKey} keeps`);
  });
  it("a lease held by a live operation still refuses a second start", async () => {
    let refusal: unknown;
    let holder = "";
    vi.mocked(dockerComposeStream).mockImplementationOnce(async () => {
      const [key] = lifecycleOperationKeys();
      assert.isDefined(key);
      holder = key;
      refusal = await command("start").catch((error) => error);
      expect(targetLocks()).toEqual(["alpha", "beta"]);
      return 0;
    });
    await expect(command("start")).rejects.toThrow("exit:0");
    expect(String(refusal)).toContain("exit:1");
    expect(String(refusal)).toContain(`operation ${holder}`);
    expect(String(refusal)).toContain("openmapx control status");
    expect(dockerComposeStream).toHaveBeenCalledTimes(1);
    expect(targetLocks()).toEqual([]);
  });
  it("releases every target when the lifecycle fails before its receipt opens", async () => {
    const release = await services.acquireConfigurationOwnership(join(root, "infra/docker"));
    try {
      await expect(command("start")).rejects.toThrow(/Configuration writer is busy/);
    } finally {
      release();
    }
    expect(dockerComposeStream).not.toHaveBeenCalled();
    expect(targetLocks()).toEqual([]);
    await expect(command("start")).rejects.toThrow("exit:0");
  });
  it("refuses to replace services when the generation moves during the migration", async () => {
    const directory = join(root, "services/api");
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      join(directory, "service.json"),
      JSON.stringify({
        id: "api",
        name: "api",
        version: "1.0.0",
        quality: "built-in",
        container: { image: "fixture/api", tag: "1" },
      }),
    );
    services.writeServiceSelectionFile(join(root, "infra/docker"), ["alpha", "api", "beta"]);
    await renderComposeForRepo({ rootDir: root, domain: "example.test" });
    vi.mocked(migrateBeforeApiUpdate).mockImplementation(async () => {
      await commitCompetingGeneration();
      return 0;
    });
    await expect(command("update", [], "api")).rejects.toThrow("exit:1");
    expect(pulls()).toEqual([["api"]]);
    expect(dockerComposeStream).not.toHaveBeenCalled();
    expect(await retainedReceipt()).toMatchObject({
      phase: "failed",
      commit: "final_committed",
      failure: { reason: "revision_conflict", failedServiceIds: ["api"] },
    });
    expect(targetLocks()).toEqual([]);
  });
});
