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
  describeOpenUpdate,
  HELPER_OVERRUN_WAIT_MS,
  type HostReleaseAttemptDeps,
  inspectHostAttempt,
  runHostReleaseAttempt,
  runHostUpdateCommand,
} from "../src/lib/host-release-attempt";
import type { LauncherContext } from "../src/lib/launcher-reexec";
import { revertRefusal } from "../src/release-helper/revert";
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
const previous = releaseWith();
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
const fence = {
  prepare: vi.fn(async (_input: unknown) => {}),
  verify: vi.fn(async (_input: unknown) => {}),
  settle: vi.fn(async (_input: unknown) => {}),
};
beforeEach(() => {
  for (const fn of Object.values(fence)) fn.mockReset();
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
      manifestDigest: candidateOf(previous).manifestDigest,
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
    fence,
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
    generationRelease: (_infra, id) => (id === G1 ? next : previous),
    releasePlatform: async () => "linux/amd64",
    inspectImage: async (reference) => ({
      id: `sha256:${"8".repeat(64)}`,
      repoDigests: [reference],
      os: "linux",
      architecture: "amd64",
      variant: null,
    }),
    pullReleaseImage: vi.fn(async () => {}),
    imagePresent: async () => true,
    pullImage: vi.fn(async () => {}),
    storage: async () => ({ unavailable: "measurement_failed" }) as const,
    revertRefusal: () => null,
    maintenanceRelease: () => undefined,
    containerRunning: async () => false,
    confirm: vi.fn(async () => true),
    runMode,
    applyLinks: vi.fn(async () => "Applied the new configuration's data links."),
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
    // The command's stop signal stops the pull and the re-executed command too.
    expect(d.value.reexecInRelease).toHaveBeenCalledWith(ociDigest, ["update", "revert", "--yes"], {
      manifestDigest: update.to.manifestDigest,
      signal,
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
      `The revert attempt ${lease.owner.operationKey} of update ${U} still runs in launcher container ${"f".repeat(64)}. Wait for it to end, then run openmapx update status.`,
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

  it("offers only revert in update status after an interrupted revert, and says why", async () => {
    const F = "f".repeat(64);
    await deadHostAttempt({ launcherContainerId: F, phase: "revert-restored" });
    const lines = await describeOpenUpdate(infraDir, {
      runningHelperAttempts: async () => [],
      agentContainerExists: async () => true,
      containerRunning: async () => false,
    });
    expect(lines).toContain(
      `Its launcher container ${F} has stopped: update revert takes over its lease.`,
    );
    expect(lines.slice(-2)).toEqual([
      "A revert of this update was interrupted; only openmapx update revert continues it.",
      "Return to v1.0.1: openmapx update revert",
    ]);
    expect(lines.join("\n")).not.toContain("update finish");
  });

  it.each(["finish", "revert"] as const)(
    "names only revert when %s meets an interrupted revert started outside the launcher",
    async (mode) => {
      await deadHostAttempt({
        launcherContainerId: null,
        phase: "revert-restored",
        operationKey: "opk1_outsideTheLauncher",
      });
      const d = deps();
      await expect(runHostReleaseAttempt(attemptInput(mode), d.value)).rejects.toThrow(
        `The revert attempt opk1_outsideTheLauncher of update ${U} was started outside the launcher, so OpenMapX cannot check whether it still runs. When no other openmapx command runs on this host, run openmapx control resolve --op opk1_outsideTheLauncher --as failed, then openmapx update revert.`,
      );
      expect(d.runMode).not.toHaveBeenCalled();
    },
  );

  it("names finish and revert when an attempt started outside the launcher left the update open", async () => {
    await deadHostAttempt({ launcherContainerId: null, operationKey: "opk1_outsideTheLauncher" });
    await expect(runHostReleaseAttempt(attemptInput("revert"), deps().value)).rejects.toThrow(
      "run openmapx control resolve --op opk1_outsideTheLauncher --as failed, then openmapx update finish or openmapx update revert.",
    );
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
      expect(fence.settle).toHaveBeenCalledExactlyOnceWith({
        rootDir: root,
        updateId: U,
        outcome: mode === "finish" ? "applied" : "contained",
      });
      expect(printed).toEqual([
        `Took over the lease of the interrupted attempt ${lease.owner.operationKey}`,
        `Update ${U} is no longer open; it ended ${outcome}.`,
        // No maintenance owes the links a finish killed after its commit may not have applied.
        ...(mode === "finish"
          ? [
              "The interrupted attempt may not have applied the update's data links: run openmapx data link.",
            ]
          : []),
      ]);
      expect(d.runMode).not.toHaveBeenCalled();
      expect(attemptFiles()).toEqual(["attempt-1.json", "attempt-2.json"]);
    },
  );

  it("preserves the hold and recovery route if reopening admission after a stopped launcher fails", async () => {
    const { lease, attempt } = await deadHostAttempt({
      launcherContainerId: "f".repeat(64),
      mode: "finish",
    });
    progress(attempt.attemptId, "committed", "soaking");
    fence.settle.mockRejectedValueOnce(Error("data link still running"));
    const d = deps();
    await expect(runHostReleaseAttempt(attemptInput("finish"), d.value)).rejects.toThrow(
      "data link still running",
    );
    expect(store().get(lease.leaseId)).toBeDefined();
    await expect(runHostReleaseAttempt(attemptInput("finish"), d.value)).resolves.toBe("committed");
    expect(store().get(lease.leaseId)).toBeUndefined();
    expect(d.runMode).not.toHaveBeenCalled();
  });

  it("keeps the lease of a closing attempt whose launcher container still runs", async () => {
    const { lease, attempt } = await deadHostAttempt({
      launcherContainerId: "f".repeat(64),
      mode: "finish",
    });
    progress(attempt.attemptId, "committed", "soaking");
    const d = deps({ containerRunning: async () => true });
    await expect(runHostReleaseAttempt(attemptInput("finish"), d.value)).rejects.toThrow(
      `The finish attempt ${lease.owner.operationKey} of update ${U} still runs in launcher container ${"f".repeat(64)} after it recorded committed. Wait for it to end, then run openmapx update status.`,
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

  it.each(["finish", "revert"] as const)(
    "verifies the selected generation's release images before %s and after pulling",
    async (mode) => {
      const release = mode === "finish" ? next : previous;
      const reference = release.images.api;
      const pullReleaseImage = vi.fn(async () => {});
      const d = deps({
        generationImages: async () => [reference],
        inspectImage: async () => ({
          id: `sha256:${"8".repeat(64)}`,
          repoDigests: mode === "finish" ? [reference] : [otherImage],
          os: "linux",
          architecture: mode === "finish" ? "arm64" : "amd64",
          variant: null,
        }),
        pullReleaseImage,
      });
      await expect(runHostReleaseAttempt(attemptInput(mode), d.value)).rejects.toThrow(
        mode === "finish" ? /linux\/arm64/ : /did not record it as pulled/,
      );
      expect(pullReleaseImage).toHaveBeenCalledWith(reference, "linux/amd64", signal);
      expect(d.value.pullImage).not.toHaveBeenCalled();
      expect(d.runMode).not.toHaveBeenCalled();
      expect(attemptFiles()).toEqual(["attempt-1.json"]);
      expect(store().list()).toEqual([]);
    },
  );

  it("reports the pruned configuration when the matching backup is still present", async () => {
    writeBackup();
    const d = deps({
      generationImages: async () => {
        services.configurationGenerationComposeFile(infraDir, G0);
        return [];
      },
      revertRefusal,
    });
    await expect(runHostReleaseAttempt(attemptInput("revert"), d.value)).rejects.toThrow(
      /revert was refused \(generation_pruned\).*no longer retained/,
    );
    expect(d.runMode).not.toHaveBeenCalled();
    expect(store().list()).toEqual([]);
  });

  it("keeps the actionable revert refusal when the generation and backup are gone", async () => {
    write("update.json", { ...update, backupId: null });
    const d = deps({
      generationImages: async () => {
        throw new Error("ENOENT: private configuration path");
      },
      revertRefusal,
    });
    await expect(runHostReleaseAttempt(attemptInput("revert"), d.value)).rejects.toThrow(
      /revert was refused \(no_backup\).*openmapx update finish/,
    );
    expect(d.runMode).not.toHaveBeenCalled();
    expect(attemptFiles()).toEqual(["attempt-1.json"]);
  });

  it.each(["revert", "finish"] as const)(
    "does not %s when it cannot read the target generation's images",
    async (mode) => {
      const d = deps({
        generationImages: async () => {
          throw new Error("Compose inspection failed");
        },
      });
      await expect(runHostReleaseAttempt(attemptInput(mode), d.value)).rejects.toThrow(
        /could not read the images of the target configuration/i,
      );
      expect(d.runMode).not.toHaveBeenCalled();
      expect(d.value.pullReleaseImage).not.toHaveBeenCalled();
      expect(store().list()).toEqual([]);
    },
  );

  it("explains why recovery stops when Docker cannot report the host platform", async () => {
    const d = deps({
      generationImages: async () => [next.images.api],
      releasePlatform: async () => {
        throw new Error("unknown architecture");
      },
    });
    await expect(runHostReleaseAttempt(attemptInput("finish"), d.value)).rejects.toThrow(
      /platform could not be read/,
    );
    expect(d.value.pullReleaseImage).not.toHaveBeenCalled();
    expect(d.runMode).not.toHaveBeenCalled();
    expect(attemptFiles()).toEqual(["attempt-1.json"]);
  });

  it("does not use a different generation's image pins for recovery", async () => {
    const d = deps({
      generationImages: async () => [previous.images.api],
      generationRelease: () => previous,
    });
    await expect(runHostReleaseAttempt(attemptInput("finish"), d.value)).rejects.toThrow(
      /generation does not pin the recorded release/,
    );
    expect(d.runMode).not.toHaveBeenCalled();
    expect(d.value.pullImage).not.toHaveBeenCalled();
  });

  it("rechecks the release image when the recovery lease is acquired", async () => {
    const reference = next.images.api;
    const d = deps({
      generationImages: async () => [reference],
      inspectImage: async () => ({
        id: `sha256:${"8".repeat(64)}`,
        repoDigests: [reference],
        os: "linux",
        architecture: store().list().length ? "arm64" : "amd64",
        variant: null,
      }),
    });
    await expect(runHostReleaseAttempt(attemptInput("finish"), d.value)).rejects.toThrow(
      /linux\/arm64/,
    );
    expect(d.runMode).not.toHaveBeenCalled();
    expect(attemptFiles()).toEqual(["attempt-1.json"]);
    expect(store().list()).toEqual([]);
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
          labels: { [services.BACKUP_RESERVED_LABELS.generation]: G0 },
          release: {
            release: update.from.releaseId,
            manifestDigest: update.from.manifestDigest.slice("sha256:".length),
            ociDigest: null,
          },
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
    "The update still needs its data links. Run openmapx system converge on this host to apply them.";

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
      // The maintenance owes them; the host finish does not apply them itself.
      expect(d.value.applyLinks).not.toHaveBeenCalled();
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

describe("recovering a killed host attempt that holds the agent", () => {
  /**
   * A host `update apply` killed while it ran: an update without a maintenance,
   * its lease on every service held. With an outcome, it was killed after
   * recording it, such as while it applied the data links after its commit.
   */
  async function killedHostApply(
    launcherContainerId: string | null = "f".repeat(64),
    outcome: ReleaseOutcome | null = null,
    ownerKind = "release.apply",
  ) {
    const lease = await backend().acquire({
      owner: hostOwner(ownerKind),
      ownerKind,
      targets: allServices,
    });
    const attemptId = randomUUID();
    write("update.json", { ...update, apiJobId: null, maintenanceId: null });
    write("attempt-1.json", {
      version: 1,
      updateId: U,
      attemptId,
      mode: "apply",
      leaseId: lease.leaseId,
      leaseChild: null,
      deadlineAt: new Date(lease.owner.deadlineAt).toISOString(),
      launchedBy: "host-cli",
      launcherContainerId,
    });
    progress(attemptId, outcome, outcome === null ? "replacing" : "soaking");
    return lease;
  }
  /** An agent start that fails busy, as `leasedHostEffect` does, while a lease holds ops-agent. */
  function agentStart(order: string[]) {
    return vi.fn(async () => {
      const busy = store()
        .list()
        .some((lease) => lease.targets.includes("ops-agent"));
      order.push(busy ? "agent-busy" : "agent");
      return busy ? 1 : 0;
    });
  }

  it.each([
    ["finish", "committed"],
    ["revert", "reverted"],
  ] as const)(
    "%s takes over a killed host apply without starting the agent, which nothing of the update waits for",
    async (mode, outcome) => {
      const lease = await killedHostApply();
      const order: string[] = [];
      const d = deps({
        agentContainerExists: async () => true,
        agentContainerRunning: async () => false,
        startAgent: agentStart(order),
      });
      const code = await runHostUpdateCommand(
        { infraDir, mode, yes: true, argv: ["update", mode], signal },
        d.value,
      );
      expect(errors).toEqual([]);
      expect(code).toBe(0);
      expect(order).toEqual([]);
      expect(d.value.startAgent).not.toHaveBeenCalled();
      expect(store().get(lease.leaseId)).toBeUndefined();
      expect(printed).toContain(
        `Took over the lease of the interrupted attempt ${lease.owner.operationKey}`,
      );
      // The killed apply is of the other mode: it only gives up its lease.
      expect(d.runMode).toHaveBeenCalledWith(mode, expect.anything());
      expect(printed).toContain(`The ${mode} of update ${U} ended ${outcome}.`);
      expect(d.observed).toEqual([expect.objectContaining({ ownerKind: `release.${mode}` })]);
      expect(store().list()).toEqual([]);
    },
  );

  it.each([
    ["finish", "committed", "applied"],
    ["revert", "reverted", "contained"],
  ] as const)(
    "releases the data fence if %s records its outcome but publishing status fails",
    async (mode, outcome, settled) => {
      await killedHostApply();
      const d = deps();
      d.runMode.mockImplementationOnce(async (_mode, input) => {
        progress(input.attempt.attemptId, outcome, "soaking");
        throw Error("cannot publish status");
      });
      expect(
        await runHostUpdateCommand(
          { infraDir, mode, yes: true, argv: ["update", mode], signal },
          d.value,
        ),
      ).toBe(1);
      expect(fence.settle).toHaveBeenCalledExactlyOnceWith({
        rootDir: root,
        updateId: U,
        outcome: settled,
      });
      expect(store().list()).toEqual([]);
    },
  );

  it.each([false, true])(
    "guides the operator to recover a committed finish when settling fails (status error %s)",
    async (failStatus) => {
      await killedHostApply();
      const d = deps();
      d.runMode.mockImplementationOnce(async (_mode, input) => {
        progress(input.attempt.attemptId, "committed", "soaking");
        if (failStatus) throw Error("cannot publish status");
        return "committed";
      });
      fence.settle.mockRejectedValueOnce(Error("database unavailable"));
      expect(
        await runHostUpdateCommand(
          { infraDir, mode: "finish", yes: true, argv: ["update", "finish"], signal },
          d.value,
        ),
      ).toBe(1);
      expect(store().list()).toMatchObject([{ ownerKind: "release.finish" }]);
      expect(printed).toContain(
        "The update recorded committed, but data jobs are still paused and this attempt keeps the services. Run openmapx update status; once this launcher has stopped, restore database access and run openmapx update finish. It only releases the services of the closed update.",
      );
      expect(printed.join(" ")).not.toContain("openmapx data link");
      // One way on: no control resolve beside update finish.
      expect(errors).toEqual([failStatus ? "cannot publish status" : "database unavailable"]);
    },
  );

  it.each(["finish", "revert"] as const)(
    "recovers an interrupted PostGIS replacement under the %s lease, then still requires the fence",
    async (mode) => {
      await killedHostApply();
      const seen = services.readReleaseProgress(infraDir, U);
      write("progress.json", {
        ...seen,
        services: [{ id: "postgis", phase: "recreate_attempted", imageId: null }],
      });
      const restorePostgis = vi.fn(async () => {
        expect(
          store()
            .list()
            .map((lease) => lease.ownerKind),
        ).toEqual([`release.${mode}`]);
      });
      const d = deps({ restorePostgis });
      fence.verify.mockRejectedValueOnce(Error("wrong fence"));
      const code = await runHostUpdateCommand(
        { infraDir, mode, yes: true, argv: ["update", mode], signal },
        d.value,
      );
      expect(code).toBe(1);
      expect(restorePostgis).toHaveBeenCalledBefore(fence.verify);
      expect(errors.join(" ")).toContain("wrong fence");
      expect(d.runMode).not.toHaveBeenCalled();
      expect(fence.settle).not.toHaveBeenCalled();
      expect(store().list()).toEqual([]);
    },
  );

  it("does not start a recovery attempt if its data admission fence is missing", async () => {
    const d = deps();
    fence.verify.mockRejectedValueOnce(Error("missing data fence"));
    await expect(runHostReleaseAttempt(attemptInput("finish"), d.value)).rejects.toThrow(
      "missing data fence",
    );
    expect(d.runMode).not.toHaveBeenCalled();
    expect(fence.settle).not.toHaveBeenCalled();
  });

  it("takes over a killed host finish before it starts the agent an agent-started update waits for", async () => {
    // attempt-1 of the agent, then a host finish killed while it held every service.
    const { lease } = await deadHostAttempt({
      launcherContainerId: "f".repeat(64),
      mode: "finish",
    });
    const order: string[] = [];
    let started = false;
    const startAgent = agentStart(order);
    const d = deps({
      agentContainerExists: async () => true,
      agentContainerRunning: async () => started,
      startAgent: vi.fn(async () => {
        const code = await startAgent();
        started = code === 0;
        return code;
      }),
    });
    d.runMode.mockImplementationOnce(async (mode, input) => {
      order.push(mode);
      progress(input.attempt.attemptId, "committed", "soaking");
      return "committed";
    });
    const code = await runHostUpdateCommand(
      { infraDir, mode: "finish", yes: true, argv: ["update", "finish"], signal },
      d.value,
    );
    expect(errors).toEqual([]);
    expect(code).toBe(0);
    // The lease was taken over first, so the agent started instead of failing busy.
    expect(order).toEqual(["agent", "resolve"]);
    expect(store().get(lease.leaseId)).toBeUndefined();
    expect(
      printed.indexOf(`Took over the lease of the interrupted attempt ${lease.owner.operationKey}`),
    ).toBeLessThan(
      printed.indexOf(
        "The operations agent is not running; starting it from the current configuration.",
      ),
    );
  });

  it("says in update status that nothing of a host apply's update waits for a missing agent", async () => {
    await killedHostApply();
    const lines = await describeOpenUpdate(infraDir, {
      runningHelperAttempts: async () => [],
      agentContainerExists: async () => false,
    });
    expect(lines).toContain(
      "No operations agent container exists; nothing of this update waits for it.",
    );
  });

  it("starts nothing while the killed apply's launcher container still runs", async () => {
    const lease = await killedHostApply();
    const order: string[] = [];
    const d = deps({
      agentContainerRunning: async () => false,
      startAgent: agentStart(order),
      containerRunning: async () => true,
    });
    const code = await runHostUpdateCommand(
      { infraDir, mode: "finish", yes: true, argv: ["update", "finish"], signal },
      d.value,
    );
    expect(code).toBe(1);
    expect(errors.at(-1)).toBe(
      `The apply attempt ${lease.owner.operationKey} of update ${U} still runs in launcher container ${"f".repeat(64)}. Wait for it to end, then run openmapx update status.`,
    );
    expect(order).toEqual([]);
    expect(store().get(lease.leaseId)?.state).toBe("held");
    expect(attemptFiles()).toEqual(["attempt-1.json"]);
    expect(d.runMode).not.toHaveBeenCalled();
  });

  it("names the data links of a host apply's finished update owed when its committed configuration is not current", async () => {
    await killedHostApply();
    const d = deps({ agentContainerRunning: async () => false });
    await expect(runHostReleaseAttempt(attemptInput("finish"), d.value)).resolves.toBe("committed");
    // The committed generation G1 is not current in this fixture.
    expect(printed).toContain(
      "The new configuration's data links were not applied: the committed configuration is not current. Run openmapx data link once data-manager answers.",
    );
    expect(d.value.applyLinks).not.toHaveBeenCalled();
  });

  const F = "f".repeat(64);
  const linksHint =
    "The interrupted attempt may not have applied the update's data links: run openmapx data link.";
  const command = (mode: "finish" | "revert", d: ReturnType<typeof deps>) =>
    runHostUpdateCommand({ infraDir, mode, yes: true, argv: ["update", mode], signal }, d.value);

  it.each(["finish", "revert"] as const)(
    "update %s takes over the lease of a host apply killed after its commit, while it applied the data links",
    async (mode) => {
      const lease = await killedHostApply(F, "committed");
      expect(services.openReleaseUpdate(infraDir)).toBeNull();
      const d = deps({
        // Under a launcher of another release: the take-over needs no re-execution.
        launcher: () => launcher(null),
        agentContainerRunning: async () => false,
        startAgent: agentStart([]),
      });
      await expect(command(mode, d)).resolves.toBe(0);
      expect(errors).toEqual([]);
      expect(store().get(lease.leaseId)).toBeUndefined();
      expect(printed).toEqual([
        `Took over the lease of the interrupted attempt ${lease.owner.operationKey}`,
        `Update ${U} is no longer open; it ended committed.`,
        linksHint,
      ]);
      expect(d.value.reexecInRelease).not.toHaveBeenCalled();
      expect(d.value.startAgent).not.toHaveBeenCalled();
      expect(d.runMode).not.toHaveBeenCalled();
      expect(attemptFiles()).toEqual(["attempt-1.json"]);
    },
  );

  it("takes the lease over once: a repeated update finish finds no update open", async () => {
    await killedHostApply(F, "committed");
    await expect(command("finish", deps())).resolves.toBe(0);
    printed = [];
    const again = deps();
    await expect(command("finish", again)).resolves.toBe(1);
    expect(printed).toEqual(["No update is open."]);
    expect(again.runMode).not.toHaveBeenCalled();
    expect(store().list()).toEqual([]);
  });

  it("settles nothing when the killed attempt commits while its launcher container is checked, and the next finish releases it", async () => {
    const { lease, attempt } = await deadHostAttempt({ launcherContainerId: F, mode: "finish" });
    const key = lease.owner.operationKey;
    // The attempt still ran when the command read its outcome; it recorded
    // its commit and was killed before Docker answered.
    const d = deps({
      containerRunning: async () => {
        progress(attempt.attemptId, "committed", "soaking");
        return false;
      },
    });
    await expect(command("finish", d)).resolves.toBe(1);
    expect(errors).toEqual([
      `The interrupted finish attempt ${key} of update ${U} recorded committed while this command checked that its launcher container ${F} had stopped, so nothing was changed. Run openmapx update finish again; it only releases the services of the closed update.`,
    ]);
    expect(fence.settle).not.toHaveBeenCalled();
    expect(store().get(lease.leaseId)?.state).toBe("held");
    expect(d.runMode).not.toHaveBeenCalled();

    printed = [];
    errors = [];
    const again = deps();
    await expect(command("finish", again)).resolves.toBe(0);
    expect(errors).toEqual([]);
    expect(fence.settle).toHaveBeenCalledExactlyOnceWith({
      rootDir: root,
      updateId: U,
      outcome: "applied",
    });
    expect(store().get(lease.leaseId)).toBeUndefined();
    expect(printed).toEqual([
      `Took over the lease of the interrupted attempt ${key}`,
      `Update ${U} is no longer open; it ended committed.`,
      linksHint,
    ]);
    expect(again.runMode).not.toHaveBeenCalled();
  });

  it("settles nothing when the killed attempt records partial while its launcher container is checked, and the next finish continues from it", async () => {
    const { lease, attempt } = await deadHostAttempt({ launcherContainerId: F, mode: "finish" });
    const key = lease.owner.operationKey;
    const d = deps({
      containerRunning: async () => {
        progress(attempt.attemptId, "partial", "replacing");
        return false;
      },
    });
    await expect(command("finish", d)).resolves.toBe(1);
    expect(errors).toEqual([
      `The interrupted finish attempt ${key} of update ${U} recorded partial while this command checked that its launcher container ${F} had stopped, so nothing was changed. Run openmapx update status, then openmapx update finish or openmapx update revert.`,
    ]);
    expect(store().get(lease.leaseId)?.state).toBe("held");
    expect(d.runMode).not.toHaveBeenCalled();

    errors = [];
    const again = deps();
    await expect(command("finish", again)).resolves.toBe(0);
    expect(errors).toEqual([]);
    expect(store().get(lease.leaseId)).toBeUndefined();
    // A partial attempt is continued by a finish of its own, not resolved.
    expect(again.runMode).toHaveBeenCalledWith("finish", expect.anything());
  });

  it("settles nothing when another attempt of the update appears while the launcher container is checked", async () => {
    const { lease } = await deadHostAttempt({ launcherContainerId: F, mode: "finish" });
    const d = deps({
      containerRunning: async () => {
        write("attempt-3.json", {
          version: 1,
          updateId: U,
          attemptId: randomUUID(),
          mode: "finish",
          leaseId: randomUUID(),
          leaseChild: null,
          deadlineAt: new Date(Date.now() + 86_400_000).toISOString(),
          launchedBy: "ops-agent",
          launcherContainerId: null,
        });
        return false;
      },
    });
    await expect(command("finish", d)).resolves.toBe(1);
    expect(errors).toEqual([
      `Update ${U} changed while this command checked the interrupted attempt ${lease.owner.operationKey}, so nothing was changed. Run openmapx update status before retrying.`,
    ]);
    expect(fence.settle).not.toHaveBeenCalled();
    expect(store().get(lease.leaseId)?.state).toBe("held");
  });

  it("keeps the lease of a host apply that recorded its commit while its launcher container still runs", async () => {
    const lease = await killedHostApply(F, "committed");
    const d = deps({ containerRunning: async () => true });
    await expect(command("finish", d)).resolves.toBe(1);
    expect(errors).toEqual([
      `The apply attempt ${lease.owner.operationKey} of update ${U} still runs in launcher container ${F} after it recorded committed. Wait for it to end, then run openmapx update status.`,
    ]);
    expect(printed).toEqual([]);
    expect(store().get(lease.leaseId)?.state).toBe("held");
  });

  it.each([
    ["committed", "--as committed, then openmapx data link."],
    ["contained", "--as failed."],
  ] as const)(
    "names control resolve for a host apply started outside the launcher that recorded %s",
    async (outcome, advice) => {
      const lease = await killedHostApply(null, outcome);
      const containerRunning = vi.fn(async () => false);
      await expect(command("finish", deps({ containerRunning }))).resolves.toBe(1);
      const key = lease.owner.operationKey;
      expect(errors).toEqual([
        `The apply attempt ${key} of update ${U} was started outside the launcher, so OpenMapX cannot check whether it still runs. When no other openmapx command runs on this host, run openmapx control resolve --op ${key} ${advice}`,
      ]);
      expect(containerRunning).not.toHaveBeenCalled();
      expect(store().get(lease.leaseId)?.state).toBe("held");
    },
  );

  it("keeps the lease of a closed update when Docker cannot say whether the launcher container runs", async () => {
    const lease = await killedHostApply(F, "committed");
    const d = deps({
      containerRunning: async () => {
        throw new Error(`Docker cannot say whether launcher container ${F} still runs.`);
      },
    });
    await expect(command("finish", d)).resolves.toBe(1);
    expect(errors).toEqual([`Docker cannot say whether launcher container ${F} still runs.`]);
    expect(store().get(lease.leaseId)?.state).toBe("held");
  });

  it("leaves a lease of another command that a closed update's attempt names", async () => {
    const lease = await killedHostApply(F, "committed", "release.finish");
    const containerRunning = vi.fn(async () => false);
    await expect(command("finish", deps({ containerRunning }))).resolves.toBe(1);
    expect(errors).toEqual([
      `The lease ${lease.leaseId} is held by release.finish ${lease.owner.operationKey}, not by the attempt that names it; it is left as it is.`,
    ]);
    expect(containerRunning).not.toHaveBeenCalled();
    expect(store().get(lease.leaseId)?.state).toBe("held");
  });

  it("leaves a closed update whose newest attempt the agent launched to the agent", async () => {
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
      deadlineAt: new Date(maintenance.owner.deadlineAt).toISOString(),
      launchedBy: "ops-agent",
      launcherContainerId: null,
    });
    progress(A1, "committed", "soaking");
    const d = deps();
    await expect(command("finish", d)).resolves.toBe(1);
    expect(printed).toEqual(["No update is open."]);
    expect(store().get(maintenance.leaseId)?.state).toBe("held");
  });

  const statusOf = (containerRunning: (id: string) => Promise<boolean>) =>
    describeOpenUpdate(infraDir, {
      runningHelperAttempts: async () => [],
      agentContainerExists: async () => true,
      containerRunning,
    });
  const unanswered = async (): Promise<boolean> => {
    throw new Error("Docker did not answer");
  };

  it.each([
    [
      "still runs",
      async () => true,
      `It still runs in launcher container ${F}; wait for it to end before finishing or reverting.`,
    ],
    [
      "has stopped",
      async () => false,
      `Its launcher container ${F} has stopped: update finish and update revert take over its lease.`,
    ],
    [
      "cannot be checked",
      unanswered,
      `Docker cannot say whether its launcher container ${F} still runs.`,
    ],
  ])(
    "says in update status whether an open host apply's launcher container %s",
    async (_case, containerRunning, line) => {
      await killedHostApply(F);
      const lines = await statusOf(containerRunning);
      expect(lines.slice(2, 4)).toEqual(["Newest attempt: apply, launched by host-cli", line]);
    },
  );

  it("offers neither finish nor revert until Docker confirms the launcher has stopped", async () => {
    await killedHostApply(F);
    const running = (await statusOf(async () => true)).join("\n");
    expect(running).not.toContain("openmapx update finish");
    expect(running).not.toContain("openmapx update revert");
    const unknown = (await statusOf(unanswered)).join("\n");
    expect(unknown).toContain("Docker cannot say");
    expect(unknown).not.toContain("openmapx update finish");
    expect(unknown).not.toContain("openmapx update revert");
    expect((await statusOf(async () => false)).slice(-2)).toEqual([
      "Finish the update: openmapx update finish",
      "Return to v1.0.1: openmapx update revert",
    ]);
  });

  it("names only finish in update status for a stopped host apply without a pre-update backup", async () => {
    await killedHostApply(F);
    write("update.json", { ...update, backupId: null });
    const lines = await statusOf(async () => false);
    expect(lines).toContain(
      `Its launcher container ${F} has stopped: update finish takes over its lease.`,
    );
    expect(lines.at(-1)).toBe("Finish the update: openmapx update finish");
    expect(lines.join("\n")).not.toContain("update revert");
  });

  it("names control resolve in update status for an open host apply started outside the launcher", async () => {
    const lease = await killedHostApply(null);
    const lines = await statusOf(async () => true);
    expect(lines.slice(2, 4)).toEqual([
      "Newest attempt: apply, launched by host-cli",
      `It was started outside the launcher, so OpenMapX cannot check whether it still runs. When no other openmapx command runs on this host, end it with openmapx control resolve --op ${lease.owner.operationKey} --as failed.`,
    ]);
  });

  it("says nothing more in update status once the host apply's lease is gone", async () => {
    const lease = await killedHostApply(F);
    await releaseLease(lease.leaseId);
    expect(await inspectHostAttempt(infraDir, U)).toMatchObject({ state: null });
    const lines = await statusOf(async () => false);
    expect(lines[3]).not.toContain("launcher");
  });

  it.each([
    [
      "has stopped",
      F,
      async (): Promise<boolean> => false,
      (key: string) =>
        `Its apply attempt ${key} still holds the services, but its launcher container ${F} has stopped: run openmapx update finish to take over its lease; it only releases the services of the closed update.`,
    ],
    [
      "still runs",
      F,
      async (): Promise<boolean> => true,
      (key: string) =>
        `Its apply attempt ${key} still runs in launcher container ${F} and holds the services until it ends.`,
    ],
    [
      "cannot be checked",
      F,
      unanswered,
      (key: string) =>
        `Its apply attempt ${key} still holds the services. Docker cannot say whether its launcher container ${F} still runs.`,
    ],
    [
      "is unknown, outside the launcher",
      null,
      async (): Promise<boolean> => false,
      (key: string) =>
        `Its apply attempt ${key} still holds the services and was started outside the launcher, so OpenMapX cannot check whether it still runs. When no other openmapx command runs on this host, run openmapx control resolve --op ${key} --as committed, then openmapx data link.`,
    ],
  ])(
    "says in update status that a closed update's host apply holds the services when its launcher container %s",
    async (_case, container, containerRunning, line) => {
      const lease = await killedHostApply(container, "committed");
      await expect(statusOf(containerRunning)).resolves.toEqual([
        "No update is open.",
        `The last update ${U}, v1.0.1 to v1.0.2, ended committed.`,
        line(lease.owner.operationKey),
      ]);
    },
  );
});
