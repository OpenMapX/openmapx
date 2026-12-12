import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as control from "@openmapx/core/build-artifacts";
import {
  canonicalJson,
  createControlRootOperationKey,
  type ExecutionRef,
  executionFingerprint,
  type ReleaseAttemptRecord,
  type ReleaseOutcome,
  type ReleaseUpdateRecord,
} from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_SETTLE_WAIT_MS,
  HELPER_OVERRUN_WAIT_MS,
  type HostReleaseAttemptDeps,
  runHostReleaseAttempt,
  runHostUpdateCommand,
} from "../src/lib/host-release-attempt";
import type { LauncherContext } from "../src/lib/launcher-reexec";
import { formatOneManifest } from "./helpers/backup-manifest";
import { candidateOf, releaseWith } from "./helpers/release-helper-instance";

const U = "3d0f7c2e-5b8a-4e1f-9c6d-2a7b8e9f0a1b";
const A1 = "8a2b4c6d-1e3f-4a5b-8c7d-9e0f1a2b3c4d";
const G0 = `cfg1_${"0".repeat(43)}`;
const G1 = `cfg1_${"1".repeat(43)}`;
const recordedId = "13c34b8c0880f6d122cdc77dd7b7e0ba2a2999a68a1e9599feee938304796c96";
const allServices = ["api", "data-manager", "ops-agent", "postgis", "web"];
const otherImage = `ghcr.io/openmapx/ops-agent@sha256:${"9".repeat(64)}`;
const ociDigest = `sha256:${"4".repeat(64)}`;
const next = releaseWith(
  Object.fromEntries(
    services.RELEASE_IMAGE_NAMES.map((name) => [
      name,
      `ghcr.io/openmapx/${name}@sha256:${"7".repeat(64)}`,
    ]),
  ),
  "v1.0.2",
);

let root: string;
let infraDir: string;
let update: ReleaseUpdateRecord;
let printed: string[];
let errors: string[];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "openmapx-host-attempt-"));
  infraDir = join(root, "infra/docker");
  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: []\n");
  mkdirSync(infraDir, { recursive: true });
  vi.stubEnv("OPENMAPX_ROOT_DIR", root);
  printed = [];
  errors = [];
  vi.spyOn(console, "error").mockImplementation((line: string) => {
    errors.push(String(line));
  });
  update = {
    version: 1,
    updateId: U,
    apiJobId: null,
    maintenanceId: null,
    from: {
      releaseId: "v1.0.1",
      manifestDigest: `sha256:${"2".repeat(64)}`,
      ociDigest: null,
      revisionId: G0,
      agentImageId: `sha256:${"3".repeat(64)}`,
    },
    to: { ...candidateOf(next), ociDigest },
    backupId: "pre-update-0193",
    createdAt: new Date().toISOString(),
  };
  write("update.json", update);
  write("attempt-1.json", {
    version: 1,
    updateId: U,
    attemptId: A1,
    mode: "apply",
    leaseId: randomUUID(),
    leaseChild: A1,
    deadlineAt: new Date(Date.now() + 86_400_000).toISOString(),
    launchedBy: "ops-agent",
    launcherContainerId: null,
  });
  progress(A1, "partial", "replacing");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function write(name: string, value: unknown) {
  services.writeReleaseRecordAtomically(
    join(services.releaseUpdateDirectory(infraDir, U), name),
    value,
  );
}
function progress(attemptId: string, outcome: ReleaseOutcome | null, phase: string) {
  write("progress.json", {
    version: 1,
    updateId: U,
    attemptId,
    outcome,
    phase,
    fingerprintBefore: null,
    committedRevisionId: G1,
    failedService: outcome === "partial" ? "api" : null,
    message: null,
    services: [],
    updatedAt: new Date().toISOString(),
  });
}
const attemptFiles = () =>
  readdirSync(services.releaseUpdateDirectory(infraDir, U)).filter((name) =>
    name.startsWith("attempt-"),
  );
const store = () =>
  control.openLeaseStore({ directory: control.leaseStoreDirectory(infraDir), purpose: "test" });
const backend = () => control.localLeaseBackend(store());

function hostOwner(kind: string, operationKey?: string): ExecutionRef {
  const deadlineAt = Date.now() + 86_400_000;
  const operationFingerprint = createHash("sha256")
    .update(canonicalJson({ kind, targets: allServices }))
    .digest("hex");
  return {
    executor: "host-cli",
    principal: "host-cli",
    executionId: randomUUID(),
    operationKey:
      operationKey ??
      createControlRootOperationKey({ notAfter: deadlineAt, nonce: randomBytes(16) }),
    operationFingerprint,
    deadlineAt,
    fingerprint: executionFingerprint({ kind, operationFingerprint, deadlineAt }),
  };
}

/** A host attempt killed while it ran: its lease held, its attempt file without an outcome. */
async function deadHostAttempt(input: {
  launcherContainerId: string | null;
  mode?: ReleaseAttemptRecord["mode"];
  phase?: string;
  operationKey?: string;
}) {
  const kind = `release.${input.mode === "finish" ? "finish" : "revert"}`;
  const lease = await backend().acquire({
    owner: hostOwner(kind, input.operationKey),
    ownerKind: kind,
    targets: allServices,
  });
  const attempt: ReleaseAttemptRecord = {
    version: 1,
    updateId: U,
    attemptId: randomUUID(),
    mode: input.mode ?? "revert",
    leaseId: lease.leaseId,
    leaseChild: null,
    deadlineAt: new Date(lease.owner.deadlineAt).toISOString(),
    launchedBy: "host-cli",
    launcherContainerId: input.launcherContainerId,
  };
  write("attempt-2.json", attempt);
  if (input.phase) progress(attempt.attemptId, null, input.phase);
  return { lease, attempt };
}

/** What `control resolve` does to a lease: settles it known and releases it. */
async function releaseLease(leaseId: string) {
  await store().update((leases) => {
    const index = leases.findIndex((lease) => lease.leaseId === leaseId);
    if (index >= 0) leases.splice(index, 1);
  });
}

function launcher(release: string | null, image = otherImage): LauncherContext {
  return {
    version: 1,
    image,
    release,
    rootDir: root,
    cwd: root,
    user: "1000:1000",
    dockerGid: 999,
    tty: false,
  };
}

interface Observed {
  ownerKind: string;
  targets: string[];
  deadlineAt: number;
}
function deps(overrides: Partial<HostReleaseAttemptDeps> = {}) {
  const observed: Observed[] = [];
  const runMode = vi.fn(
    async (mode: ReleaseAttemptRecord["mode"], input: { attempt: ReleaseAttemptRecord }) => {
      for (const lease of store().list())
        observed.push({
          ownerKind: lease.ownerKind,
          targets: lease.targets,
          deadlineAt: lease.owner.deadlineAt,
        });
      const outcome: ReleaseOutcome = mode === "finish" ? "committed" : "reverted";
      progress(input.attempt.attemptId, outcome, "soaking");
      return outcome;
    },
  );
  const value: Partial<HostReleaseAttemptDeps> = {
    launcher: () => null,
    ownContainerId: async () => recordedId,
    imageIdOf: async () => `sha256:${"8".repeat(64)}`,
    reexecInRelease: vi.fn(async () => 0),
    runningHelperAttempts: async () => [],
    agentContainerExists: async () => true,
    agentContainerRunning: async () => true,
    startAgent: vi.fn(async () => 0),
    serviceIds: async () => allServices,
    generationImages: async () => [],
    imagePresent: async () => true,
    pullImage: vi.fn(async () => {}),
    storage: async () => ({ unavailable: "measurement_failed" }) as const,
    revertRefusal: () => null,
    maintenanceRelease: () => undefined,
    containerRunning: async () => false,
    confirm: vi.fn(async () => true),
    runMode,
    sleep: async () => {},
    now: () => Date.now(),
    print: (line) => printed.push(line),
    ...overrides,
  };
  return { value, observed, runMode };
}
const signal = new AbortController().signal;
const attemptInput = (mode: "finish" | "revert") => ({
  infraDir,
  updateId: U,
  mode,
  yes: true,
  signal,
});

describe("re-execution in the candidate's release", () => {
  it("re-executes by the update's registry digest when the launcher runs another image", async () => {
    const d = deps({ launcher: () => launcher(null) });
    const code = await runHostUpdateCommand(
      { infraDir, mode: "revert", yes: true, argv: ["update", "revert", "--yes"], signal },
      d.value,
    );
    expect(code).toBe(0);
    expect(d.value.reexecInRelease).toHaveBeenCalledWith(ociDigest, ["update", "revert", "--yes"], {
      manifestDigest: update.to.manifestDigest,
    });
    expect(d.runMode).not.toHaveBeenCalled();
  });

  it("does not re-execute when the launcher already runs the candidate's release", async () => {
    const d = deps({ launcher: () => launcher(update.to.manifestDigest) });
    await expect(
      runHostUpdateCommand(
        { infraDir, mode: "revert", yes: true, argv: ["update", "revert", "--yes"], signal },
        d.value,
      ),
    ).resolves.toBe(0);
    expect(d.value.reexecInRelease).not.toHaveBeenCalled();
    expect(d.runMode).toHaveBeenCalledOnce();
  });

  it("does not re-execute when the launcher's image is the candidate's helper image", async () => {
    const d = deps({
      launcher: () => launcher(null),
      imageIdOf: async () => update.to.helperImageId,
    });
    await runHostUpdateCommand(
      { infraDir, mode: "finish", yes: true, argv: ["update", "finish"], signal },
      d.value,
    );
    expect(d.value.reexecInRelease).not.toHaveBeenCalled();
    expect(d.runMode).toHaveBeenCalledOnce();
  });

  it("never re-executes again once the run names a release", async () => {
    const d = deps({ launcher: () => launcher(`sha256:${"9".repeat(64)}`) });
    const code = await runHostUpdateCommand(
      { infraDir, mode: "revert", yes: true, argv: ["update", "revert"], signal },
      d.value,
    );
    expect(code).toBe(1);
    expect(d.value.reexecInRelease).not.toHaveBeenCalled();
    expect(errors.join("\n")).toContain("nothing was re-executed");
  });

  it("refuses an update without a registry digest under the launcher", async () => {
    write("update.json", { ...update, to: { ...update.to, ociDigest: null } });
    const d = deps({ launcher: () => launcher(null) });
    const code = await runHostUpdateCommand(
      { infraDir, mode: "revert", yes: true, argv: ["update", "revert"], signal },
      d.value,
    );
    expect(code).toBe(1);
    expect(errors).toContain(
      "This update's release has no registry digest; run the command from a checkout.",
    );
    expect(d.value.reexecInRelease).not.toHaveBeenCalled();
  });

  it("runs in-process outside the launcher and says so", async () => {
    const d = deps();
    await runHostUpdateCommand(
      { infraDir, mode: "finish", yes: true, argv: ["update", "finish"], signal },
      d.value,
    );
    expect(printed).toContain(
      "Running the checkout's release helper; production hosts use the launcher.",
    );
  });

  it("prints the error and exits 1 when an update record cannot be read", async () => {
    writeFileSync(join(services.releaseUpdateDirectory(infraDir, U), "update.json"), "{", {
      mode: 0o600,
    });
    const d = deps();
    await expect(
      runHostUpdateCommand(
        { infraDir, mode: "finish", yes: true, argv: ["update", "finish"], signal },
        d.value,
      ),
    ).resolves.toBe(1);
    expect(errors.join("\n")).toContain(`The record of release update ${U} cannot be read`);
    expect(d.runMode).not.toHaveBeenCalled();
  });
});

describe("the in-process host attempt", () => {
  it("revert runs with the API down, under a 24-hour host lease on every service, and releases it", async () => {
    const d = deps({ launcher: () => launcher(update.to.manifestDigest) });
    const before = Date.now();
    await expect(runHostReleaseAttempt(attemptInput("revert"), d.value)).resolves.toBe("reverted");
    expect(d.observed).toHaveLength(1);
    expect(d.observed[0]).toMatchObject({ ownerKind: "release.revert", targets: allServices });
    expect(d.observed[0]?.deadlineAt).toBeGreaterThanOrEqual(before + 86_400_000);
    expect(d.observed[0]?.deadlineAt).toBeLessThanOrEqual(Date.now() + 86_400_000);
    expect(services.newestReleaseAttempt(infraDir, U)).toMatchObject({
      mode: "revert",
      launchedBy: "host-cli",
      leaseChild: null,
      launcherContainerId: recordedId,
      deadlineAt: new Date(d.observed[0]?.deadlineAt ?? 0).toISOString(),
    });
    expect(store().list()).toEqual([]);
  });

  it("names no launcher container outside the launcher", async () => {
    const d = deps();
    await runHostReleaseAttempt(attemptInput("finish"), d.value);
    expect(services.newestReleaseAttempt(infraDir, U)).toMatchObject({
      mode: "finish",
      launcherContainerId: null,
    });
  });

  it("refuses to start under the launcher when its own container cannot be identified", async () => {
    const d = deps({
      launcher: () => launcher(update.to.manifestDigest),
      ownContainerId: async () => null,
    });
    await expect(runHostReleaseAttempt(attemptInput("revert"), d.value)).rejects.toThrow(
      "Cannot identify this launcher container; run openmapx control status",
    );
    expect(attemptFiles()).toEqual(["attempt-1.json"]);
    expect(store().list()).toEqual([]);
  });

  it("takes over the lease of a killed host attempt and continues as resolve", async () => {
    const { lease, attempt } = await deadHostAttempt({ launcherContainerId: "f".repeat(64) });
    const d = deps();
    await expect(runHostReleaseAttempt(attemptInput("revert"), d.value)).resolves.toBe("reverted");
    expect(store().get(lease.leaseId)).toBeUndefined();
    expect(printed).toContain(
      `Took over the lease of the interrupted attempt ${lease.owner.operationKey}`,
    );
    expect(d.observed).toEqual([expect.objectContaining({ ownerKind: "release.revert" })]);
    expect(d.runMode).toHaveBeenCalledWith("resolve", expect.anything());
    expect(services.newestReleaseAttempt(infraDir, U)?.attemptId).not.toBe(attempt.attemptId);
  });

  it("takes over the lease of a host attempt killed after it recorded its outcome, with that outcome", async () => {
    const { lease, attempt } = await deadHostAttempt({
      launcherContainerId: "f".repeat(64),
      mode: "finish",
    });
    progress(attempt.attemptId, "partial", "replacing");
    const d = deps();
    await expect(runHostReleaseAttempt(attemptInput("finish"), d.value)).resolves.toBe("committed");
    expect(store().get(lease.leaseId)).toBeUndefined();
    expect(d.runMode).toHaveBeenCalledWith("finish", expect.anything());
  });

  it("refuses while the killed attempt's launcher container still runs, writing nothing", async () => {
    const { lease } = await deadHostAttempt({ launcherContainerId: "f".repeat(64) });
    const d = deps({ containerRunning: async () => true });
    await expect(runHostReleaseAttempt(attemptInput("revert"), d.value)).rejects.toThrow(
      `The interrupted attempt ${lease.owner.operationKey} still runs in launcher container ${"f".repeat(64)}.`,
    );
    expect(store().get(lease.leaseId)?.state).toBe("held");
    expect(attemptFiles()).toEqual(["attempt-1.json", "attempt-2.json"]);
  });

  it("refuses to continue an attempt started outside the launcher until control resolve released its lease", async () => {
    const { lease } = await deadHostAttempt({
      launcherContainerId: null,
      operationKey: "opk1_outsideTheLauncher",
    });
    const d = deps();
    await expect(runHostReleaseAttempt(attemptInput("revert"), d.value)).rejects.toThrow(
      "openmapx control resolve --op opk1_outsideTheLauncher --as failed",
    );
    expect(d.runMode).not.toHaveBeenCalled();
    expect(attemptFiles()).toEqual(["attempt-1.json", "attempt-2.json"]);
    await releaseLease(lease.leaseId);
    await expect(runHostReleaseAttempt(attemptInput("revert"), d.value)).resolves.toBe("reverted");
    expect(d.runMode).toHaveBeenCalledWith("resolve", expect.anything());
  });

  it("refuses finish after an interrupted revert passed reverting", async () => {
    await deadHostAttempt({ launcherContainerId: "f".repeat(64), phase: "revert-restore" });
    const d = deps();
    await expect(runHostReleaseAttempt(attemptInput("finish"), d.value)).rejects.toThrow(
      `A revert of ${U} was interrupted; run openmapx update revert to continue it.`,
    );
    expect(d.runMode).not.toHaveBeenCalled();
  });

  it("finishes after a killed revert that had not passed reverting, without resolving the revert", async () => {
    const { lease } = await deadHostAttempt({
      launcherContainerId: "f".repeat(64),
      phase: "reverting",
    });
    const d = deps();
    await expect(runHostReleaseAttempt(attemptInput("finish"), d.value)).resolves.toBe("committed");
    expect(store().get(lease.leaseId)).toBeUndefined();
    expect(d.runMode).toHaveBeenCalledWith("finish", expect.anything());
  });

  it.each([
    ["finish", "committed"],
    ["revert", "reverted"],
  ] as const)(
    "releases the lease of a host %s killed after it closed the update with %s",
    async (mode, outcome) => {
      const { lease, attempt } = await deadHostAttempt({
        launcherContainerId: "f".repeat(64),
        mode,
      });
      progress(attempt.attemptId, outcome, "soaking");
      const d = deps();
      await expect(runHostReleaseAttempt(attemptInput(mode), d.value)).resolves.toBe(outcome);
      expect(store().get(lease.leaseId)).toBeUndefined();
      expect(printed).toEqual([
        `Took over the lease of the interrupted attempt ${lease.owner.operationKey}`,
        `Update ${U} is no longer open; it ended ${outcome}.`,
      ]);
      expect(d.runMode).not.toHaveBeenCalled();
      expect(attemptFiles()).toEqual(["attempt-1.json", "attempt-2.json"]);
    },
  );

  it("keeps the lease of a closing attempt whose launcher container still runs", async () => {
    const { lease, attempt } = await deadHostAttempt({
      launcherContainerId: "f".repeat(64),
      mode: "finish",
    });
    progress(attempt.attemptId, "committed", "soaking");
    const d = deps({ containerRunning: async () => true });
    await expect(runHostReleaseAttempt(attemptInput("finish"), d.value)).rejects.toThrow(
      `The interrupted attempt ${lease.owner.operationKey} still runs in launcher container ${"f".repeat(64)}.`,
    );
    expect(store().get(lease.leaseId)?.state).toBe("held");
  });

  it("pulls the committed generation a finish replaces when the killed attempt wrote no progress", async () => {
    const { lease } = await deadHostAttempt({
      launcherContainerId: "f".repeat(64),
      mode: "finish",
    });
    const generationImages = vi.fn(async () => ["ghcr.io/openmapx/api@sha256:1"]);
    const present = new Set<string>();
    const pullImage = vi.fn(async (reference: string) => {
      present.add(reference);
    });
    const d = deps({
      generationImages,
      imagePresent: async (reference) => present.has(reference),
      pullImage,
    });
    await runHostReleaseAttempt(attemptInput("finish"), d.value);
    expect(d.runMode).toHaveBeenCalledWith("resolve", expect.anything());
    expect(store().get(lease.leaseId)).toBeUndefined();
    expect(generationImages).toHaveBeenCalledWith(infraDir, G1);
    // Pulled for the attempt's own instance.
    expect(pullImage.mock.calls).toEqual([
      ["ghcr.io/openmapx/api@sha256:1", expect.any(AbortSignal), infraDir],
    ]);
  });

  it("starts the agent first, under its own lease, when no agent container exists", async () => {
    const order: string[] = [];
    const d = deps({
      agentContainerExists: async () => false,
      agentContainerRunning: async () => false,
      startAgent: vi.fn(async () => {
        order.push("agent");
        return 0;
      }),
    });
    d.runMode.mockImplementationOnce(async (_mode, input) => {
      order.push("attempt");
      progress(input.attempt.attemptId, "committed", "soaking");
      return "committed";
    });
    await runHostReleaseAttempt(attemptInput("finish"), d.value);
    expect(order).toEqual(["agent", "attempt"]);
    expect(d.value.startAgent).toHaveBeenCalledWith(infraDir);
  });

  it("changes nothing else when the agent cannot be started", async () => {
    const d = deps({
      agentContainerExists: async () => false,
      agentContainerRunning: async () => false,
      startAgent: async () => 1,
    });
    await expect(runHostReleaseAttempt(attemptInput("finish"), d.value)).rejects.toThrow(
      "The operations agent could not be started",
    );
    expect(attemptFiles()).toEqual(["attempt-1.json"]);
  });

  /** The agent's maintenance root of the update, named by the apply attempt, held. */
  async function heldMaintenance() {
    const maintenance = await backend().acquire({
      owner: {
        executor: "ops-agent",
        principal: "api",
        executionId: `job1_${"a".repeat(32)}`,
        operationKey: `opk1_${"b".repeat(32)}`,
        operationFingerprint: "a".repeat(64),
        fingerprint: "b".repeat(64),
        deadlineAt: Date.now() + 26 * 3_600_000,
      },
      ownerKind: "configurationMaintenance.prepare",
      targets: allServices,
    });
    write("attempt-1.json", {
      version: 1,
      updateId: U,
      attemptId: A1,
      mode: "apply",
      leaseId: maintenance.leaseId,
      leaseChild: A1,
      deadlineAt: new Date(Date.now() + 86_400_000).toISOString(),
      launchedBy: "ops-agent",
      launcherContainerId: null,
    });
    return maintenance;
  }

  it("starts a stopped agent, whose maintenance it would otherwise wait for", async () => {
    const maintenance = await heldMaintenance();
    let started = false;
    const d = deps({
      agentContainerRunning: async () => started,
      startAgent: vi.fn(async () => {
        started = true;
        return 0;
      }),
      // The started agent settles its maintenance.
      sleep: async () => releaseLease(maintenance.leaseId),
    });
    await expect(runHostReleaseAttempt(attemptInput("finish"), d.value)).resolves.toBe("committed");
    expect(d.value.startAgent).toHaveBeenCalledWith(infraDir);
    expect(printed).toContain(
      "The operations agent is not running; starting it from the current configuration.",
    );
  });

  it("gives up, naming the lease and its resolve command, when the maintenance stays held without a helper", async () => {
    const maintenance = await heldMaintenance();
    let now = Date.now();
    let polls = 0;
    const d = deps({
      now: () => now,
      sleep: async () => {
        polls += 1;
        now += 5_000;
      },
    });
    const failure = runHostReleaseAttempt(attemptInput("finish"), d.value);
    await expect(failure).rejects.toThrow(
      `configurationMaintenance.prepare ${maintenance.owner.operationKey} of update ${U} is still held, 10 minutes after`,
    );
    await expect(failure).rejects.toThrow(
      `openmapx control resolve --op ${maintenance.owner.operationKey} --as committed|failed`,
    );
    expect(polls).toBe(AGENT_SETTLE_WAIT_MS / 5_000);
    expect(d.runMode).not.toHaveBeenCalled();
    expect(printed[0]).toContain(
      `Waiting for configurationMaintenance.prepare ${maintenance.owner.operationKey} of update ${U} to end. Check it with openmapx update status`,
    );
  });

  it("gives up on a helper that runs past its attempt's deadline", async () => {
    await heldMaintenance();
    let now = Date.now() + 86_400_000;
    const d = deps({
      runningHelperAttempts: async () => [A1],
      now: () => now,
      sleep: async () => {
        now += 60_000;
      },
    });
    await expect(runHostReleaseAttempt(attemptInput("finish"), d.value)).rejects.toThrow(
      `A release helper of update ${U} still runs, past its deadline`,
    );
    expect(now - Date.now()).toBeLessThan(86_400_000 + HELPER_OVERRUN_WAIT_MS + 120_000);
    expect(d.runMode).not.toHaveBeenCalled();
  });

  it("waits while a helper or the maintenance root of the update is held, then exits when the update closed meanwhile", async () => {
    const maintenance = await backend().acquire({
      owner: {
        executor: "ops-agent",
        principal: "api",
        executionId: `job1_${"a".repeat(32)}`,
        operationKey: `opk1_${"b".repeat(32)}`,
        operationFingerprint: "a".repeat(64),
        fingerprint: "b".repeat(64),
        deadlineAt: Date.now() + 26 * 3_600_000,
      },
      ownerKind: "configurationMaintenance.prepare",
      targets: allServices,
    });
    const A2 = randomUUID();
    write("attempt-1.json", {
      version: 1,
      updateId: U,
      attemptId: A1,
      mode: "apply",
      leaseId: maintenance.leaseId,
      leaseChild: A1,
      deadlineAt: new Date(Date.now() + 86_400_000).toISOString(),
      launchedBy: "ops-agent",
      launcherContainerId: null,
    });
    write("attempt-2.json", {
      version: 1,
      updateId: U,
      attemptId: A2,
      mode: "resolve",
      leaseId: maintenance.leaseId,
      leaseChild: A2,
      deadlineAt: new Date(Date.now() + 86_400_000).toISOString(),
      launchedBy: "ops-agent",
      launcherContainerId: null,
    });
    progress(A2, null, "replacing");
    let polls = 0;
    const d = deps({
      runningHelperAttempts: async () => (polls < 2 ? [A2] : []),
      sleep: async () => {
        polls += 1;
        if (polls === 2) {
          progress(A2, "committed", "soaking");
        }
        if (polls === 3) await releaseLease(maintenance.leaseId);
      },
    });
    await expect(runHostReleaseAttempt(attemptInput("finish"), d.value)).resolves.toBe("committed");
    expect(polls).toBe(3);
    expect(d.runMode).not.toHaveBeenCalled();
    expect(store().list()).toEqual([]);
    expect(printed).toContain(`Update ${U} is no longer open; it ended committed.`);
  });

  it("does not wait for a plan-mode helper", async () => {
    let polls = 0;
    const d = deps({
      runningHelperAttempts: async () => [randomUUID()],
      sleep: async () => {
        polls += 1;
      },
    });
    await runHostReleaseAttempt(attemptInput("finish"), d.value);
    expect(polls).toBe(0);
  });

  it("makes every image of the committed generation present before a finish's lease", async () => {
    const present = new Set(["ghcr.io/openmapx/api@sha256:1"]);
    const pullImage = vi.fn(async (reference: string) => {
      expect(store().list()).toEqual([]);
      present.add(reference);
    });
    const generationImages = vi.fn(async () => [
      "ghcr.io/openmapx/api@sha256:1",
      "ghcr.io/openmapx/web@sha256:2",
    ]);
    const d = deps({
      generationImages,
      imagePresent: async (reference) => present.has(reference),
      pullImage,
    });
    await runHostReleaseAttempt(attemptInput("finish"), d.value);
    expect(generationImages).toHaveBeenCalledWith(infraDir, G1);
    expect(pullImage.mock.calls.map(([reference]) => reference)).toEqual([
      "ghcr.io/openmapx/web@sha256:2",
    ]);
  });

  it("pulls the original generation's images before a revert's checks, and writes nothing when a pull fails", async () => {
    const generationImages = vi.fn(async () => ["ghcr.io/openmapx/api@sha256:0"]);
    const d = deps({
      generationImages,
      imagePresent: async () => false,
      pullImage: async () => {
        throw new Error("registry unreachable");
      },
    });
    await expect(runHostReleaseAttempt(attemptInput("revert"), d.value)).rejects.toThrow(
      "The image ghcr.io/openmapx/api@sha256:0 could not be pulled, so the update was left as it is: registry unreachable",
    );
    expect(generationImages).toHaveBeenCalledWith(infraDir, G0);
    expect(attemptFiles()).toEqual(["attempt-1.json"]);
    expect(store().list()).toEqual([]);
  });

  it("refuses a revert the checks refuse, with the images still missing after the pull", async () => {
    const revertRefusal = vi.fn(() => ({
      code: "images_missing" as const,
      message: "ghcr.io/openmapx/api@sha256:0 is not on the host",
    }));
    const d = deps({
      generationImages: async () => ["ghcr.io/openmapx/api@sha256:0"],
      imagePresent: async () => false,
      revertRefusal,
    });
    await expect(runHostReleaseAttempt(attemptInput("revert"), d.value)).rejects.toThrow(
      "The revert was refused (images_missing): ghcr.io/openmapx/api@sha256:0 is not on the host",
    );
    expect(revertRefusal).toHaveBeenCalledWith(
      expect.objectContaining({
        missingImages: ["ghcr.io/openmapx/api@sha256:0"],
        restored: false,
      }),
    );
    expect(attemptFiles()).toEqual(["attempt-1.json"]);
  });

  function writeBackup() {
    const backups = join(infraDir, "backups", "pre-update-0193");
    mkdirSync(backups, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(backups, "manifest.json"),
      JSON.stringify(
        formatOneManifest({
          name: "pre-update-0193",
          createdAt: "2026-12-01T10:00:00.000Z",
          services: [],
        }),
      ),
      { mode: 0o600 },
    );
  }

  it("refuses a stale confirmation after a competing finish", async () => {
    writeBackup();
    const d = deps({
      confirm: async () => {
        await runHostReleaseAttempt(attemptInput("finish"), deps().value);
        return true;
      },
    });
    await expect(
      runHostReleaseAttempt({ ...attemptInput("revert"), yes: false }, d.value),
    ).rejects.toThrow(/changed/);
    expect(d.runMode).not.toHaveBeenCalled();
    expect(attemptFiles()).toHaveLength(2);
  });

  it("asks before a revert unless --yes, and changes nothing when it is declined", async () => {
    writeBackup();
    const confirm = vi.fn(async () => false);
    const d = deps({ confirm });
    await expect(
      runHostReleaseAttempt({ ...attemptInput("revert"), yes: false }, d.value),
    ).rejects.toThrow("The revert was not confirmed; nothing was changed.");
    expect(confirm).toHaveBeenCalledWith(
      expect.arrayContaining([
        "This returns the instance to v1.0.1.",
        "The database returns to 2026-12-01T10:00:00.000Z. Everything written after that is lost.",
      ]),
    );
    expect(attemptFiles()).toEqual(["attempt-1.json"]);
    expect(d.runMode).not.toHaveBeenCalled();
  });

  const owedLinks =
    "The update's data links are still owed; this command does not apply them. Once the API runs, run converge (openmapx system converge, or Converge in Admin → System), as the attention item there says.";

  it.each(["partial", "unknown"] as const)(
    "leaves a finish of a maintenance's %s update committed and points at converge for the owed data links",
    async (outcome) => {
      const maintenanceId = randomUUID();
      write("update.json", { ...update, maintenanceId });
      const maintenanceRelease = vi.fn(() => ({ updateId: U, outcome, hardlinks: null }));
      const d = deps({ maintenanceRelease });
      await expect(runHostReleaseAttempt(attemptInput("finish"), d.value)).resolves.toBe(
        "committed",
      );
      const newest = services.newestReleaseAttempt(infraDir, U);
      expect(newest).toMatchObject({ mode: "finish", launchedBy: "host-cli" });
      expect(services.readReleaseProgress(infraDir, U)).toMatchObject({
        attemptId: newest?.attemptId,
        outcome: "committed",
      });
      expect(store().list()).toEqual([]);
      expect(maintenanceRelease).toHaveBeenCalledWith(infraDir, maintenanceId);
      expect(printed).toContain(owedLinks);
    },
  );

  it.each([
    ["the links were applied", { updateId: U, outcome: "partial", hardlinks: "applied" }],
    ["the links failed", { updateId: U, outcome: "partial", hardlinks: "failed" }],
    ["the maintenance committed", { updateId: U, outcome: "committed", hardlinks: null }],
    ["the record names another update", { updateId: A1, outcome: "partial", hardlinks: null }],
    ["no record exists", undefined],
  ] as const)("says nothing about data links when %s", async (_case, release) => {
    write("update.json", { ...update, maintenanceId: randomUUID() });
    const d = deps({ maintenanceRelease: () => release });
    await expect(runHostReleaseAttempt(attemptInput("finish"), d.value)).resolves.toBe("committed");
    expect(printed).not.toContain(owedLinks);
  });

  it("says nothing about data links when the record cannot be read", async () => {
    write("update.json", { ...update, maintenanceId: randomUUID() });
    const maintenanceRelease = vi.fn(() => {
      throw new Error("unreadable");
    });
    await expect(
      runHostReleaseAttempt(attemptInput("finish"), deps({ maintenanceRelease }).value),
    ).resolves.toBe("committed");
    expect(maintenanceRelease).toHaveBeenCalled();
    expect(printed).not.toContain(owedLinks);
  });

  it("says nothing about data links for an update without a maintenance", async () => {
    const maintenanceRelease = vi.fn(() => ({
      updateId: U,
      outcome: "partial" as const,
      hardlinks: null,
    }));
    await runHostReleaseAttempt(attemptInput("finish"), deps({ maintenanceRelease }).value);
    expect(maintenanceRelease).not.toHaveBeenCalled();
    expect(printed).not.toContain(owedLinks);
  });

  it("settles the lease with an unknown outcome when the attempt throws", async () => {
    const d = deps();
    d.runMode.mockRejectedValueOnce(new Error("helper crashed"));
    await expect(runHostReleaseAttempt(attemptInput("finish"), d.value)).rejects.toThrow(
      "helper crashed",
    );
    expect(store().list()).toEqual([]);
  });
});
