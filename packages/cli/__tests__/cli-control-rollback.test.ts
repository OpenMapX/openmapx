import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { leaseStoreDirectory, openLeaseStore } from "@openmapx/core/build-artifacts";
import { services } from "@openmapx/core/server";
import { Command } from "commander";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { releaseProvenance } from "../../core/src/services/__fixtures__/release-provenance";
import { renderComposeForRepo } from "../src/commands/compose";
import { registerControlCommands } from "../src/commands/control";
import { dockerCompose, dockerComposeStream, engineDocker } from "../src/lib/docker";
import { applyGeneratedHardlinksBeforeStart } from "../src/lib/hardlinks";
import { imagePresent, pullGenerationImage } from "../src/lib/host-release-attempt";
import { PROVIDER_POLICY_BASELINE } from "../src/lib/provider-baseline";
import { assertDatabaseAllowsRollback, planRollback, type RollbackPlan } from "../src/lib/rollback";
import { readRollbackContainers, readRollbackDrift } from "../src/lib/rollback-host";
import { generationImages } from "../src/release-helper/revert";
import { candidateOf, releaseWith } from "./helpers/release-helper-instance";

vi.setConfig({ testTimeout: 60000 });

// The Docker and data-manager edges; generations, leases and the renderer are real.
vi.mock("../src/lib/docker", async (original) => ({
  ...(await original<typeof import("../src/lib/docker")>()),
  engineDocker: vi.fn(),
  dockerCompose: vi.fn(),
  dockerComposeStream: vi.fn(),
  // A recreation that fails with an exit code reports a known outcome while the daemon answers.
  dockerDaemonReachable: vi.fn(async () => true),
}));
vi.mock("../src/lib/hardlinks", async (original) => ({
  ...(await original<typeof import("../src/lib/hardlinks")>()),
  applyGeneratedHardlinksBeforeStart: vi.fn(async () => undefined),
}));
vi.mock("../src/lib/rollback-host", async (original) => ({
  ...(await original<typeof import("../src/lib/rollback-host")>()),
  readRollbackContainers: vi.fn(),
  readRollbackDrift: vi.fn(),
}));
vi.mock("../src/release-helper/revert", async (original) => ({
  ...(await original<typeof import("../src/release-helper/revert")>()),
  generationImages: vi.fn(),
}));
vi.mock("../src/lib/host-release-attempt", async (original) => ({
  ...(await original<typeof import("../src/lib/host-release-attempt")>()),
  imagePresent: vi.fn(),
  pullGenerationImage: vi.fn(),
}));

const ids = ["alpha", "api", "community-tiles", "data-manager", "postgis", "web"];
/** The stack's containers as the rollback reads them, every one this installation's. */
const STACK: services.DriftContainer[] = [];
let root: string;
let infraDir: string;
let printed: string[];
/** What the rollback did, in order, with the generation current when it did it. */
let events: Array<{ event: string; current: string | null }>;

/** A release manifest; a higher digit is a later release. */
function manifest(release: string, digit: string, when?: number): services.ReleaseManifest {
  return {
    schemaVersion: 1,
    release,
    images: Object.fromEntries(
      services.RELEASE_IMAGE_NAMES.map((name) => [
        name,
        `ghcr.io/openmapx/${name}@sha256:${digit.repeat(64)}`,
      ]),
    ) as services.ReleaseManifest["images"],
    ...releaseProvenance(),
    ...(when
      ? {
          databaseMigrationHead: {
            tag: `00${digit}0_release`,
            when: PROVIDER_POLICY_BASELINE + when,
          },
        }
      : {}),
    sourceSequence: Number(digit),
  };
}

function record(event: string) {
  events.push({ event, current: services.currentConfigurationGeneration(infraDir) });
}

/** The services the rollback recreated, in order. */
function recreated(): string[] {
  return vi
    .mocked(dockerComposeStream)
    .mock.calls.map((call) => call[0])
    .filter((args) => args[0] === "up")
    .map((args) => args.at(-1) ?? "");
}

function generations(): string[] {
  return readdirSync(join(infraDir, services.CONFIGURATION_GENERATIONS)).filter((name) =>
    name.startsWith("cfg1_"),
  );
}

function rollbackLeases() {
  return openLeaseStore({ directory: leaseStoreDirectory(infraDir), purpose: "test" })
    .list()
    .filter((lease) => lease.ownerKind === "control.rollback");
}

function newestAppliedMigration(value: number | "fails") {
  vi.mocked(dockerCompose).mockResolvedValue(
    value === "fails"
      ? { exitCode: 1, stdout: "", stderr: "service postgis is not running" }
      : { exitCode: 0, stdout: `${PROVIDER_POLICY_BASELINE + value}|0|\n`, stderr: "" },
  );
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "openmapx-rollback-"));
  infraDir = join(root, "infra/docker");
  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: []\n");
  mkdirSync(infraDir, { recursive: true });
  for (const id of ids) {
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
    OPENMAPX_ENABLED_SERVICES: "",
    POSTGRES_PASSWORD: "p".repeat(24),
    BETTER_AUTH_SECRET: "a".repeat(32),
  }))
    vi.stubEnv(key, value);
  printed = [];
  for (const stream of ["log", "error", "warn"] as const)
    vi.spyOn(console, stream).mockImplementation((line: string) => {
      printed.push(String(line));
    });
  vi.spyOn(process, "exit").mockImplementation((code) => {
    throw Error(`exit:${code}`);
  });
  events = [];
  vi.mocked(dockerComposeStream)
    .mockReset()
    .mockImplementation(async (args) => {
      record(`recreate ${args.at(-1)}`);
      return 0;
    });
  vi.mocked(dockerCompose).mockReset();
  vi.mocked(applyGeneratedHardlinksBeforeStart)
    .mockReset()
    .mockImplementation(async () => {
      record("applyGeneratedHardlinksBeforeStart");
    });
  vi.mocked(readRollbackContainers).mockReset().mockResolvedValue(STACK);
  vi.mocked(readRollbackDrift).mockReset().mockResolvedValue({});
  vi.mocked(generationImages).mockReset().mockResolvedValue([]);
  vi.mocked(imagePresent).mockReset().mockResolvedValue(true);
  vi.mocked(pullGenerationImage)
    .mockReset()
    .mockImplementation(async (reference) => {
      record(`pull ${reference}`);
    });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

async function render(selected: string[], release: services.ReleaseManifest | null) {
  services.writeServiceSelectionFile(infraDir, selected);
  return (await renderComposeForRepo({ rootDir: root, domain: "example.test", release }))
    .revisionId;
}
async function rollback(...args: string[]) {
  const program = new Command().exitOverride();
  registerControlCommands(program);
  return program.parseAsync(["node", "openmapx", "control", "rollback", ...args]);
}

describe("rollback plan", () => {
  it("targets the configuration applied with the previous release", async () => {
    expect(() => planRollback(infraDir)).toThrow(/No configuration/);
    const first = await render(["alpha"], manifest("release-1", "1", 100));
    expect(() => planRollback(infraDir)).toThrow(/No retained configuration pins an older release/);
    const second = await render(["alpha", "api"], manifest("release-2", "2", 200));
    // A later render keeps release-2, so the target stays the first generation.
    const third = await render(["alpha", "api"], manifest("release-2", "2", 200));
    const plan = planRollback(infraDir);
    expect(plan).toMatchObject({ currentRevisionId: third, targetRevisionId: first });
    expect(second).not.toBe(third);
    expect(plan.current.manifest.release).toBe("release-2");
    expect(plan.target.manifest.release).toBe("release-1");
  });

  it("refuses when every retained configuration pins the applied release", async () => {
    await render(["alpha"], manifest("release-1", "1", 100));
    await render(["alpha", "api"], manifest("release-1", "1", 100));
    expect(() => planRollback(infraDir)).toThrow(/none is retained/);
  });

  it("skips a configuration left without pins by clearing the pin", async () => {
    const first = await render(["alpha"], manifest("release-1", "1", 100));
    await render(["alpha"], manifest("release-2", "2", 200));
    await render(["alpha"], null);
    expect(() => planRollback(infraDir)).toThrow(/applied configuration pins no release/);
    const current = await render(["alpha"], manifest("release-2", "2", 200));
    expect(planRollback(infraDir)).toMatchObject({
      currentRevisionId: current,
      targetRevisionId: first,
    });
  });
});

describe("the database check", () => {
  const plan = (
    target: services.ReleaseManifest,
    current: services.ReleaseManifest = manifest("release-2", "2", 200),
  ): RollbackPlan => ({
    currentRevisionId: `cfg1_${"b".repeat(43)}`,
    targetRevisionId: `cfg1_${"a".repeat(43)}`,
    current: {
      manifest: current,
      manifestDigest: services.releaseManifestDigest(current),
      ociDigest: null,
    },
    target: {
      manifest: target,
      manifestDigest: services.releaseManifestDigest(target),
      ociDigest: null,
    },
  });

  const fingerprint = (newestMigrationAt: number | null): services.DatabaseFingerprint => ({
    newestMigrationAt:
      newestMigrationAt === null ? null : PROVIDER_POLICY_BASELINE + newestMigrationAt,
    extensionMigrations: { count: 0, newestAppliedAt: null },
  });

  it("refuses when the database has a migration newer than the target release's newest", () => {
    expect(() =>
      assertDatabaseAllowsRollback(plan(manifest("release-1", "1", 100)), fingerprint(200)),
    ).toThrow(/newer than release release-1 \(its newest is 0010_release\)/);
  });

  it("refuses a rollout to the previous unsupported baseline even with its own restored database", () => {
    const target = manifest("pre-beta", "1");
    target.databaseMigrationHead = { tag: "0001_database_objects", when: 1797807026266 };
    expect(() =>
      assertDatabaseAllowsRollback(plan(target), {
        ...fingerprint(0),
        newestMigrationAt: target.databaseMigrationHead.when,
      }),
    ).toThrow(/provider policy baseline/);
    const journal = JSON.parse(
      readFileSync(
        join(import.meta.dirname, "../../../apps/api/src/db/migrations/meta/_journal.json"),
        "utf8",
      ),
    );
    expect(journal.entries).toContainEqual(
      expect.objectContaining({ tag: "0001_database_objects", when: PROVIDER_POLICY_BASELINE }),
    );
  });

  it("allows a database at or before the target release's newest migration", () => {
    expect(() =>
      assertDatabaseAllowsRollback(plan(manifest("release-1", "1", 100)), fingerprint(100)),
    ).not.toThrow();
    expect(() =>
      assertDatabaseAllowsRollback(plan(manifest("release-1", "1", 100)), fingerprint(50)),
    ).not.toThrow();
    expect(() =>
      assertDatabaseAllowsRollback(plan(manifest("release-1", "1", 100)), fingerprint(null)),
    ).toThrow(/provider policy baseline/);
  });
});

describe("openmapx control rollback", () => {
  it("refuses an older engine even when the volume retains both clusters", async () => {
    const file = join(root, "services/postgis/service.json");
    const definition = JSON.parse(readFileSync(file, "utf8"));
    definition.volumes = [{ name: "openmapx-pgdata", mountAt: "/var/lib/postgresql" }];
    writeFileSync(file, JSON.stringify(definition));
    await render(["postgis"], manifest("release-1", "1", 100));
    const current = await render(["postgis"], manifest("release-2", "2", 100));
    newestAppliedMigration(100);
    vi.mocked(engineDocker).mockImplementation(async (args) => {
      expect(rollbackLeases()).toHaveLength(1);
      if (args[0] === "volume") return "openmapx_openmapx-pgdata";
      if (args[0] === "image") return '["PG_MAJOR=18"]';
      if (args[0] === "run") return "18\n19\n";
      return "";
    });
    await expect(rollback("--yes")).rejects.toThrow(/postgis.*18.*19/);
    expect(services.currentConfigurationGeneration(infraDir)).toBe(current);
    expect(recreated()).toEqual([]);
  });

  it.each(["update", "schema"])("rechecks the %s under the rollback lease", async (change) => {
    await render(["alpha"], manifest("release-1", "1", 100));
    const current = await render(["alpha"], manifest("release-2", "2", 200));
    newestAppliedMigration(100);
    vi.mocked(generationImages).mockImplementationOnce(async () => {
      expect(rollbackLeases()).toHaveLength(1);
      if (change === "schema") newestAppliedMigration(200);
      else {
        const updateId = "3d0f7c2e-5b8a-4e1f-9c6d-2a7b8e9f0a1b";
        services.writeReleaseRecordAtomically(
          join(services.releaseUpdateDirectory(infraDir, updateId), "update.json"),
          {
            version: 1,
            updateId,
            from: {
              releaseId: "release-2",
              manifestDigest: `sha256:${"2".repeat(64)}`,
              ociDigest: null,
              revisionId: current,
            },
            to: candidateOf(releaseWith({}, "v1.0.3")),
            backupId: null,
            createdAt: new Date().toISOString(),
          },
        );
      }
      return [];
    });
    await expect(rollback("--yes")).rejects.toThrow(
      change === "schema" ? /newer than release release-1/ : /is open.*openmapx update status/,
    );
    expect(services.currentConfigurationGeneration(infraDir)).toBe(current);
    expect(recreated()).toEqual([]);
  });

  it("prints the plan and the configuration it reverts, and changes nothing without --yes", async () => {
    await render(["alpha"], manifest("release-1", "1", 100));
    const current = await render(["alpha", "api"], manifest("release-2", "2", 200));
    newestAppliedMigration(100);
    await expect(rollback()).rejects.toThrow("exit:0");
    const output = printed.join("\n");
    expect(output).toContain("(release release-2)");
    expect(output).toContain("(release release-1)");
    expect(output).toContain("reverts every configuration change made since");
    expect(output).toContain("Services it does not select keep running");
    expect(output).toContain("Run again with --yes");
    expect(services.currentConfigurationGeneration(infraDir)).toBe(current);
    expect(dockerComposeStream).not.toHaveBeenCalled();
  });

  it("refuses when the database is newer than the previous release and changes nothing", async () => {
    await render(["alpha"], manifest("release-1", "1", 100));
    const current = await render(["alpha"], manifest("release-2", "2", 200));
    newestAppliedMigration(200);
    await expect(rollback("--yes")).rejects.toThrow(/newer than release release-1/);
    expect(services.currentConfigurationGeneration(infraDir)).toBe(current);
    expect(dockerComposeStream).not.toHaveBeenCalled();
  });

  it("refuses when the database's migrations cannot be read", async () => {
    await render(["alpha"], manifest("release-1", "1", 100));
    await render(["alpha"], manifest("release-2", "2", 200));
    newestAppliedMigration("fails");
    await expect(rollback("--yes")).rejects.toThrow(
      /Database fingerprint unavailable.*service postgis is not running; postgis must be running/,
    );
    expect(dockerComposeStream).not.toHaveBeenCalled();
  });

  it("makes the previous generation current without rendering and recreates drifted services in rollback order", async () => {
    const roots = ["api", "postgis", "web"];
    const previous = await render(roots, manifest("release-1", "1", 100));
    const current = await render(roots, manifest("release-2", "2", 200));
    const before = generations();
    newestAppliedMigration(90);
    vi.mocked(readRollbackDrift).mockResolvedValue({
      api: "image",
      web: "current",
      postgis: "definition",
    });
    await expect(rollback("--yes")).rejects.toThrow("exit:0");
    expect(generations().sort()).toEqual(before.sort());
    expect(services.currentConfigurationGeneration(infraDir)).toBe(previous);
    expect(services.readAppliedRelease(infraDir)?.manifest.release).toBe("release-1");
    expect(vi.mocked(readRollbackDrift).mock.calls).toEqual([[infraDir, previous, STACK]]);
    expect(recreated()).toEqual(["api", "postgis"]);
    expect(vi.mocked(dockerComposeStream).mock.calls[0]?.[0]).toEqual([
      "up",
      "-d",
      "--force-recreate",
      "--no-deps",
      "--pull",
      "never",
      "api",
    ]);
    // Every recreate ran from the previous generation.
    expect(events.every(({ current: at }) => at === previous)).toBe(true);
    expect(rollbackLeases()).toEqual([]);
    const audit = readFileSync(join(infraDir, "state/host/control-audit.jsonl"), "utf8");
    const lastAudit = audit.trim().split("\n").at(-1);
    assert.isDefined(lastAudit);
    expect(JSON.parse(lastAudit)).toMatchObject({
      action: "rollback",
      from: current,
      to: previous,
      exitCode: 0,
    });
  });

  it("recreates a service without a drift reading, and a missing one", async () => {
    await render(["alpha", "api", "postgis"], manifest("release-1", "1", 100));
    await render(["alpha", "api", "postgis"], manifest("release-2", "2", 200));
    newestAppliedMigration(90);
    vi.mocked(readRollbackDrift).mockResolvedValue({ api: "current", postgis: "missing" });
    await expect(rollback("--yes")).rejects.toThrow("exit:0");
    expect(recreated()).toEqual(["postgis", "alpha"]);
  });

  it("refuses another installation's container under the lease before the pointer moves", async () => {
    await render(["alpha", "api"], manifest("release-1", "1", 100));
    const current = await render(["alpha", "api"], manifest("release-2", "2", 200));
    newestAppliedMigration(90);
    vi.mocked(readRollbackContainers).mockImplementation(async () => {
      expect(rollbackLeases()).toHaveLength(1);
      record("readRollbackContainers");
      throw new Error(
        "The container 0123456789ab carries the Compose labels of the service api but was not created from this installation's configuration, so nothing acts on it.",
      );
    });
    await expect(rollback("--yes")).rejects.toThrow(
      /the service api but was not created from this installation's configuration/,
    );
    expect(events).toEqual([{ event: "readRollbackContainers", current }]);
    expect(services.currentConfigurationGeneration(infraDir)).toBe(current);
    expect(readRollbackDrift).not.toHaveBeenCalled();
    expect(dockerComposeStream).not.toHaveBeenCalled();
    expect(rollbackLeases()).toEqual([]);
  });

  it("reads the stack's containers once, before the pointer moves, and hashes those", async () => {
    await render(["alpha", "api"], manifest("release-1", "1", 100));
    const current = await render(["alpha", "api"], manifest("release-2", "2", 200));
    newestAppliedMigration(90);
    vi.mocked(readRollbackContainers).mockImplementation(async () => {
      expect(rollbackLeases()).toHaveLength(1);
      record("readRollbackContainers");
      return STACK;
    });
    await expect(rollback("--yes")).rejects.toThrow("exit:0");
    expect(readRollbackContainers).toHaveBeenCalledTimes(1);
    expect(events[0]).toEqual({ event: "readRollbackContainers", current });
    expect(vi.mocked(readRollbackDrift).mock.calls[0]?.[2]).toBe(STACK);
  });

  it("recreates every service the previous configuration enables when drift cannot be read", async () => {
    await render(["alpha", "api"], manifest("release-1", "1", 100));
    await render(["alpha", "api"], manifest("release-2", "2", 200));
    newestAppliedMigration(90);
    vi.mocked(readRollbackDrift).mockRejectedValue(new Error("docker is gone"));
    await expect(rollback("--yes")).rejects.toThrow("exit:0");
    expect(recreated()).toEqual(["api", "alpha"]);
    expect(printed.join("\n")).toContain("docker is gone");
  });

  it("refuses to roll forward after a revert", async () => {
    const older = await render(["alpha"], manifest("release-1", "1", 100));
    const newer = await render(["alpha"], manifest("release-2", "2", 200));
    // A revert makes the older generation current again and keeps the newer one.
    await services.makeGenerationCurrent(infraDir, older);
    newestAppliedMigration(90);
    await expect(rollback("--yes")).rejects.toThrow(
      "No retained configuration pins an older release",
    );
    expect(services.currentConfigurationGeneration(infraDir)).toBe(older);
    expect(generations()).toContain(newer);
    expect(dockerComposeStream).not.toHaveBeenCalled();
  });

  it("applies the target's hardlink plan before the recreates", async () => {
    const previous = await render(["alpha"], manifest("release-1", "1", 100));
    await render(["alpha"], manifest("release-2", "2", 200));
    newestAppliedMigration(90);
    await expect(rollback("--yes")).rejects.toThrow("exit:0");
    expect(events.map(({ event }) => event)).toEqual([
      "applyGeneratedHardlinksBeforeStart",
      "recreate alpha",
    ]);
    expect(events[0]?.current).toBe(previous);
  });

  it("pulls a removed engine image before moving the pointer", async () => {
    const previous = await render(["alpha"], manifest("release-1", "1", 100));
    const current = await render(["alpha"], manifest("release-2", "2", 200));
    newestAppliedMigration(90);
    const engine = "fixture/martin:0.9";
    vi.mocked(generationImages).mockResolvedValue(["fixture/alpha:1", engine]);
    const pulled = new Set<string>();
    vi.mocked(imagePresent).mockImplementation(
      async (reference) => reference !== engine || pulled.has(reference),
    );
    vi.mocked(pullGenerationImage).mockImplementation(async (reference) => {
      record(`pull ${reference}`);
      pulled.add(reference);
    });
    await expect(rollback("--yes")).rejects.toThrow("exit:0");
    expect(vi.mocked(generationImages).mock.calls).toEqual([[infraDir, previous]]);
    expect(events[0]).toEqual({ event: `pull ${engine}`, current });
    expect(events.slice(1).every(({ current: at }) => at === previous)).toBe(true);
    // Pulled for this instance, whose registry decides the credentials.
    expect(vi.mocked(pullGenerationImage).mock.calls).toEqual([
      [engine, expect.any(AbortSignal), infraDir],
    ]);
  });

  it("refuses with the image named and changes nothing when a pull fails", async () => {
    await render(["alpha"], manifest("release-1", "1", 100));
    const current = await render(["alpha"], manifest("release-2", "2", 200));
    newestAppliedMigration(90);
    vi.mocked(generationImages).mockResolvedValue(["fixture/martin:0.9"]);
    vi.mocked(imagePresent).mockResolvedValue(false);
    vi.mocked(pullGenerationImage).mockRejectedValue(new Error("manifest unknown"));
    await expect(rollback("--yes")).rejects.toThrow(
      "The image fixture/martin:0.9 could not be pulled, so nothing was rolled back: manifest unknown",
    );
    expect(services.currentConfigurationGeneration(infraDir)).toBe(current);
    expect(dockerComposeStream).not.toHaveBeenCalled();
    expect(rollbackLeases()).toEqual([]);
  });

  it("restores retired services through the target's selection", async () => {
    await render(["alpha", "community-tiles"], manifest("release-1", "1", 100));
    // The newer release retired community-tiles.
    await render(["alpha"], manifest("release-2", "2", 200));
    expect(services.readServiceSelectionFile(infraDir)).not.toContain("community-tiles");
    newestAppliedMigration(90);
    await expect(rollback("--yes")).rejects.toThrow("exit:0");
    expect(services.readServiceSelectionFile(infraDir)).toContain("community-tiles");
    expect(recreated()).toContain("community-tiles");
  });

  it("keeps the host lease held when a recreate fails, and attempts the rest", async () => {
    await render(["alpha", "api", "postgis"], manifest("release-1", "1", 100));
    await render(["alpha", "api", "postgis"], manifest("release-2", "2", 200));
    newestAppliedMigration(90);
    vi.mocked(dockerComposeStream).mockImplementation(async (args) =>
      args.at(-1) === "api" ? 3 : 0,
    );
    await expect(rollback("--yes")).rejects.toThrow("exit:1");
    expect(recreated()).toEqual(["api", "postgis", "alpha"]);
    const output = printed.join("\n");
    expect(output).toContain("Recreating api failed (exit 3)");
    expect(output).toContain("did not start from it");
    expect(output).toContain("openmapx control resolve --op");
    // Its outcome is unknown: the targets stay held until the operator resolves it.
    const leases = rollbackLeases();
    expect(leases).toHaveLength(1);
    expect(leases[0]?.state).toBe("recovery_required");
  });

  it("says so when the previous configuration kept no Traefik routes", async () => {
    const previous = await render(["alpha"], manifest("release-1", "1", 100));
    await render(["alpha"], manifest("release-2", "2", 200));
    rmSync(join(infraDir, services.CONFIGURATION_GENERATIONS, previous, "traefik"), {
      recursive: true,
    });
    newestAppliedMigration(90);
    await expect(rollback("--yes")).rejects.toThrow("exit:0");
    expect(services.currentConfigurationGeneration(infraDir)).toBe(previous);
    expect(printed.join("\n")).toContain(
      "That configuration was applied before its Traefik routes were kept with it, so the routes stay as they are now.",
    );
  });

  it("warns with variable names when .env changed since the target", async () => {
    await render(["alpha"], manifest("release-1", "1", 100));
    await render(["alpha"], manifest("release-2", "2", 200));
    const envFile = join(infraDir, ".env");
    writeFileSync(envFile, "NEW_VAR=1\n");
    chmodSync(envFile, 0o600);
    newestAppliedMigration(90);
    await expect(rollback()).rejects.toThrow("exit:0");
    const output = printed.join("\n");
    expect(output).toContain(
      "`.env` has changed since this configuration was applied. The services will start with today's `.env`.",
    );
    expect(output).toContain("Added since: NEW_VAR");
  });

  it("holds the lease when selection publication fails after the pointer moves", async () => {
    const target = await render(["alpha"], manifest("release-1", "1", 100));
    await render(["alpha", "api"], manifest("release-2", "2", 200));
    newestAppliedMigration(100);
    const selection = services.serviceSelectionPath(infraDir);
    rmSync(selection);
    mkdirSync(selection);
    await expect(rollback("--yes")).rejects.toThrow("exit:1");
    expect(services.currentConfigurationGeneration(infraDir)).toBe(target);
    expect(rollbackLeases()[0]?.state).toBe("recovery_required");
    expect(printed.join("\n")).toContain("openmapx control resolve --op");
    expect(recreated()).toEqual([]);
  });

  it("keeps the services held and audits the rollback when it fails after its commit", async () => {
    await render(["alpha"], manifest("release-1", "1", 100));
    const current = await render(["alpha"], manifest("release-2", "2", 200));
    newestAppliedMigration(100);
    vi.mocked(applyGeneratedHardlinksBeforeStart).mockRejectedValueOnce(new Error("links failed"));
    await expect(rollback("--yes")).rejects.toThrow("exit:1");
    expect(services.currentConfigurationGeneration(infraDir)).not.toBe(current);
    const output = printed.join("\n");
    expect(output).toContain("links failed");
    expect(output).toContain("The previous configuration is current, but the rollback stopped");
    expect(output).toContain("openmapx control resolve --op");
    const leases = rollbackLeases();
    expect(leases).toHaveLength(1);
    expect(leases[0]?.state).toBe("recovery_required");
    const audit = readFileSync(join(infraDir, "state/host/control-audit.jsonl"), "utf8");
    expect(JSON.parse(audit.trim().split("\n").at(-1) ?? "")).toMatchObject({
      action: "rollback",
      from: current,
      exitCode: 1,
      error: "links failed",
    });
  });

  it("attempts the remaining recreates when one cannot be started, and keeps the services held", async () => {
    await render(["alpha", "api", "postgis"], manifest("release-1", "1", 100));
    await render(["alpha", "api", "postgis"], manifest("release-2", "2", 200));
    newestAppliedMigration(90);
    vi.mocked(dockerComposeStream).mockImplementation(async (args) => {
      if (args.at(-1) === "api") throw new Error("spawn docker ENOENT");
      return 0;
    });
    await expect(rollback("--yes")).rejects.toThrow("exit:1");
    expect(recreated()).toEqual(["api", "postgis", "alpha"]);
    const output = printed.join("\n");
    expect(output).toContain("Recreating api failed (spawn docker ENOENT)");
    expect(output).toContain("did not start from it");
    expect(output).toContain("openmapx control resolve --op");
    expect(rollbackLeases()[0]?.state).toBe("recovery_required");
  });
});
