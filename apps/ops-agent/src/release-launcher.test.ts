import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { releaseStepKey } from "@openmapx/core/build-artifacts";
import {
  createControlRootOperationKey,
  RELEASE_HELPER_IMAGE_LABEL,
  type ReleaseAttemptRecord,
} from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  agentImageId,
  apiJobId,
  candidateAgentImageId,
  fromRevision,
  helperRevision,
  maintenanceId,
  type ReleaseHost,
  releaseHost,
} from "./__fixtures__/release-maintenance";
import { readBackupLabels } from "./administrative-runtime";
import {
  launchReleaseAttempt,
  maintenanceReleaseRoot,
  observeHostReleaseAttempts,
  observeReleaseAttempt,
  ReleaseAttemptNotStarted,
  settleReleaseAttemptChildren,
} from "./release-launcher";

let host: ReleaseHost;

const launchApply = (cancelled = () => false) => {
  const release = host.adapters.release;
  if (!release) throw Error("No release adapters");
  return release.launch(host.file, { mode: "apply", cancelled, signal: AbortSignal.timeout(5000) });
};
const iso = (ms: number) => new Date(ms).toISOString();

describe("the release helper's launcher", () => {
  beforeEach(async () => {
    host = await releaseHost();
  });
  afterEach(() => host.close());

  it("writes update.json once and the attempt, and delegates a step and a nested helper child before running the helper", async () => {
    let checkpoint: unknown;
    let childrenAtRun: unknown[] = [];
    host.docker.onRun = () => {
      checkpoint = services.readReleaseProgress(host.infraDir, host.updateId());
      childrenAtRun = host.leases.readSync(host.leaseId)?.children ?? [];
    };
    const launched = await launchApply();
    const update = services.readReleaseUpdate(host.infraDir, launched.updateId);
    expect(update).toMatchObject({
      version: 1,
      apiJobId,
      maintenanceId,
      from: { releaseId: "1.0.0", revisionId: fromRevision, agentImageId },
      to: { releaseId: "1.1.0", helperImageId: candidateAgentImageId },
      backupId: null,
    });
    expect(services.newestReleaseAttempt(host.infraDir, launched.updateId)).toEqual({
      version: 1,
      updateId: launched.updateId,
      attemptId: launched.attemptId,
      mode: "apply",
      leaseId: host.leaseId,
      leaseChild: launched.attemptId,
      deadlineAt: iso(host.clock.now + 86_400_000),
      launchedBy: "ops-agent",
      launcherContainerId: null,
    });
    expect(launched).toMatchObject({ attemptNumber: 1, containerId: expect.any(String) });
    const lease = host.leases.readSync(host.leaseId);
    // The root keeps its identity: the preparation's, admitted for 26 hours.
    expect(lease?.owner).toEqual(host.file.plan.prepare);
    const children = lease?.children.map((child) => [
      child.phase,
      child.recipient,
      child.parentKey === null,
      child.state,
    ]);
    expect(children).toEqual([
      ["release-handoff", "ops-agent", true, "held"],
      ["release-helper", "release-helper", false, "held"],
    ]);
    // The children were recorded before the container existed.
    expect(childrenAtRun).toHaveLength(2);
    expect(checkpoint).toMatchObject({
      attemptId: launched.attemptId,
      phase: "verifying",
      outcome: null,
    });
    const reservation = host.file.plan.reservations.find(
      (value) => value.phase === "release-handoff",
    );
    const step = lease?.children[0];
    expect(step?.key).toBe(releaseStepKey(host.file.plan.prepare.operationKey));
    expect(step?.execution).toMatchObject({
      operationKey: reservation?.execution.operationKey,
      operationFingerprint: reservation?.operationFingerprint,
      deadlineAt: host.file.plan.prepare.deadlineAt,
    });
    const run = host.docker.calls.find((call) => call[0] === "run") ?? [];
    expect(run).toContain(candidateAgentImageId);
    expect(run).toContain("--pull=never");
  });

  it("names the pre-update backup only when the API took it for this update", async () => {
    host.backups[`pre-update-${apiJobId}`] = { "openmapx.job": apiJobId };
    const { updateId } = await launchApply();
    expect(services.readReleaseUpdate(host.infraDir, updateId).backupId).toBe(
      `pre-update-${apiJobId}`,
    );
  });

  // The labels the API's update job gives the pre-update backup.
  const apiBackupLabels = () => ({
    "openmapx.purpose": "pre-update",
    "openmapx.job": apiJobId,
    "openmapx.targetRelease": "1.1.0",
    "openmapx.generation": fromRevision,
  });

  it("names the pre-update backup labelled as the API's update job labels it", async () => {
    host.backups[`pre-update-${apiJobId}`] = apiBackupLabels();
    const { updateId } = await launchApply();
    expect(services.readReleaseUpdate(host.infraDir, updateId).backupId).toBe(
      `pre-update-${apiJobId}`,
    );
  });

  it.runIf(process.platform === "linux")(
    "reads the pre-update backup's id from the labels its manifest names",
    async () => {
      const backupId = `pre-update-${apiJobId}`;
      const directory = join(host.infraDir, "backups", backupId);
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeFileSync(
        join(directory, "manifest.json"),
        JSON.stringify({
          formatVersion: 1,
          instanceId: "4c1f3a52-8d0e-4b7a-9e21-6f5d8c3b2a10",
          name: backupId,
          createdAt: "2026-12-08T10:00:00.000Z",
          expiresAt: "2027-01-07T10:00:00.000Z",
          scope: "services",
          labels: apiBackupLabels(),
          release: null,
          databaseMigration: null,
          keys: { secretsKey: "a".repeat(64), erasureJournalKey: "b".repeat(64) },
          services: [{ id: "postgis", version: "1.0.0" }],
          components: [],
        }),
        { mode: 0o600 },
      );
      host.deps.readBackupLabels = (id) => readBackupLabels(host.deps.rootDir, id);
      const { updateId } = await launchApply();
      expect(services.readReleaseUpdate(host.infraDir, updateId).backupId).toBe(backupId);
    },
  );

  it("records null as backupId when the pre-update backup was declined or is another job's", async () => {
    host.backups[`pre-update-${apiJobId}`] = { "openmapx.job": "another-job" };
    const { updateId } = await launchApply();
    expect(services.readReleaseUpdate(host.infraDir, updateId).backupId).toBeNull();
  });

  it("refuses before anything changes when the candidate lists no common interface version", async () => {
    host.docker.label = "2";
    await expect(launchApply()).rejects.toMatchObject({ errorClass: "release_refused" });
    expect(host.docker.calls.find((call) => call[0] === "image")?.join(" ")).toContain(
      RELEASE_HELPER_IMAGE_LABEL,
    );
    expect(services.listReleaseUpdates(host.infraDir)).toEqual([]);
    expect(host.leases.readSync(host.leaseId)?.children).toEqual([]);
    expect(host.docker.ran()).toBe(false);
  });

  it("does not launch while another operation runs, nor after a cancel", async () => {
    let others = 1;
    let cancelled = false;
    host.deps.otherActiveOperations = () => others;
    const pending = launchApply(() => cancelled);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(host.docker.ran()).toBe(false);
    cancelled = true;
    others = 0;
    const failure = await pending.catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ReleaseAttemptNotStarted);
    expect(host.docker.ran()).toBe(false);
  });

  it("launches nothing when its helper child is no longer held", async () => {
    let others = 1;
    host.deps.otherActiveOperations = () => others;
    const pending = launchApply();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await host.adapters.cancelLease(host.file);
    others = 0;
    await expect(pending).rejects.toBeInstanceOf(ReleaseAttemptNotStarted);
    expect(host.docker.ran()).toBe(false);
  });

  it("treats an attempt as launched when docker run failed after creating its container", async () => {
    host.docker.failRun = true;
    host.docker.onRun = (attemptId) => {
      host.docker.containers.set(attemptId, { id: "f".repeat(64), state: "created" });
    };
    const launched = await launchApply();
    expect(launched).toMatchObject({ attemptNumber: 1, containerId: "f".repeat(64) });
    host.docker.onRun = undefined;
    // Without a container, the attempt never started.
    const update = services.readReleaseUpdate(host.infraDir, launched.updateId);
    await expect(
      launchReleaseAttempt(host.deps, {
        update,
        mode: "resolve",
        root: maintenanceReleaseRoot(host.file),
        cancelled: () => false,
        signal: AbortSignal.timeout(5000),
      }),
    ).rejects.toBeInstanceOf(ReleaseAttemptNotStarted);
  });

  it("writes the first attempt without a helper when an update without one can never launch it", async () => {
    const launched = await launchApply();
    const update = services.readReleaseUpdate(host.infraDir, launched.updateId);
    rmSync(
      join(services.releaseUpdateDirectory(host.infraDir, launched.updateId), "attempt-1.json"),
    );
    host.docker.label = "2";
    const failure = await launchReleaseAttempt(host.deps, {
      update,
      mode: "apply",
      root: maintenanceReleaseRoot(host.file),
      cancelled: () => false,
      signal: AbortSignal.timeout(5000),
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ReleaseAttemptNotStarted);
    expect((failure as Error).cause).toMatchObject({ errorClass: "release_refused" });
    expect(services.listReleaseAttempts(host.infraDir, launched.updateId)).toEqual([
      expect.objectContaining({
        attemptId: (failure as ReleaseAttemptNotStarted).attempt.attemptId,
        leaseChild: null,
        deadlineAt: iso(host.file.plan.prepare.deadlineAt),
      }),
    ]);
    // A later attempt of an update that has one is refused without a record.
    await expect(
      launchReleaseAttempt(host.deps, {
        update,
        mode: "resolve",
        root: maintenanceReleaseRoot(host.file),
        cancelled: () => false,
        signal: AbortSignal.timeout(5000),
      }),
    ).rejects.toMatchObject({ errorClass: "release_refused" });
    expect(services.listReleaseAttempts(host.infraDir, launched.updateId)).toHaveLength(1);
  });

  it("launches no resolve with less than ten minutes before its child's deadline", async () => {
    const launched = await launchApply();
    const update = services.readReleaseUpdate(host.infraDir, launched.updateId);
    host.clock.now = host.file.plan.prepare.deadlineAt - 3_600_000 - 599_999;
    await expect(
      launchReleaseAttempt(host.deps, {
        update,
        mode: "resolve",
        root: maintenanceReleaseRoot(host.file),
        cancelled: () => false,
        signal: AbortSignal.timeout(5000),
      }),
    ).rejects.toThrow(/No release helper attempt fits/);
    expect(services.nextAttemptNumber(host.infraDir, launched.updateId)).toBe(2);
  });

  it("observes a running, an overdue and an exited helper", async () => {
    const launched = await launchApply();
    const attempt = services.newestReleaseAttempt(host.infraDir, launched.updateId);
    if (!attempt) throw Error("No attempt");
    const rootDeadline = host.file.plan.prepare.deadlineAt;
    const observe = () =>
      observeReleaseAttempt(host.deps, launched.updateId, attempt, rootDeadline);
    expect(await observe()).toEqual({ state: "running" });
    host.clock.now = Date.parse(attempt.deadlineAt) + 3_600_000;
    expect(await observe()).toEqual({ state: "overdue" });
    host.helperExits({ outcome: null });
    expect(await observe()).toEqual({ state: "exited-without-outcome" });
    host.helperExits({ outcome: "rolled_back", failedService: "api" });
    expect(await observe()).toMatchObject({
      state: "exited",
      progress: { outcome: "rolled_back", failedService: "api" },
    });
    host.docker.containers.clear();
    expect((await observe()).state).toBe("exited");
  });

  it("settles the helper child and then the step as known, once", async () => {
    const launched = await launchApply();
    const attempt = services.newestReleaseAttempt(host.infraDir, launched.updateId);
    if (!attempt) throw Error("No attempt");
    const root = maintenanceReleaseRoot(host.file);
    await settleReleaseAttemptChildren(host.deps, root, attempt, "unknown", { step: false });
    expect(host.leases.readSync(host.leaseId)?.children.map((child) => child.state)).toEqual([
      "held",
      "settled",
    ]);
    await settleReleaseAttemptChildren(host.deps, root, attempt, "unknown");
    await settleReleaseAttemptChildren(host.deps, root, attempt, "unknown");
    const children = host.leases.readSync(host.leaseId)?.children ?? [];
    expect(children.map((child) => [child.state, child.settlement?.outcome])).toEqual([
      ["settled", "committed"],
      ["settled", "committed"],
    ]);
  });
});

/**
 * The host operator's CLI finishes and reverts an update; the agent only
 * repairs the public status a host attempt killed after its outcome left
 * behind, and launches, settles and releases nothing for it.
 */
describe("repairing the status of the host operator's release attempts", () => {
  let updated: ReleaseHost;
  const signal = () => AbortSignal.timeout(5000);
  beforeEach(async () => {
    updated = await releaseHost();
    updated.backups[`pre-update-${apiJobId}`] = { "openmapx.job": apiJobId };
    await updated.maintenance.applySteps(maintenanceId, apiJobId, signal());
    updated.helperExits({ outcome: "partial", committedRevisionId: helperRevision });
    await updated.maintenance.tick(signal());
    if (updated.leases.readSync(updated.leaseId))
      throw Error("The release maintenance kept its root");
  });
  afterEach(() => updated.close());
  const observe = () => observeHostReleaseAttempts({ infraDir: updated.infraDir }, signal());
  const statusPath = () => services.updateStatusPath(updated.infraDir);
  const status = () => JSON.parse(readFileSync(statusPath(), "utf8"));
  /** A host attempt of the open update, as `update finish` or `update revert` records it. */
  function writeHostAttempt(attempt: Partial<ReleaseAttemptRecord> = {}): ReleaseAttemptRecord {
    const updateId = updated.updateId();
    const number = services.nextAttemptNumber(updated.infraDir, updateId);
    const written: ReleaseAttemptRecord = {
      version: 1,
      updateId,
      attemptId: crypto.randomUUID(),
      mode: "finish",
      leaseId: crypto.randomUUID(),
      leaseChild: null,
      deadlineAt: new Date(updated.clock.now + 3_600_000).toISOString(),
      launchedBy: "host-cli",
      launcherContainerId: null,
      ...attempt,
    };
    services.writeReleaseRecordAtomically(
      join(services.releaseUpdateDirectory(updated.infraDir, updateId), `attempt-${number}.json`),
      written,
    );
    return written;
  }
  /** A host lease of a release root, as the CLI holds it while its attempt runs. */
  async function holdHostRoot(ownerKind: "release.apply" | "release.finish" | "release.revert") {
    const deadlineAt = updated.clock.now + 3_600_000;
    return updated.leases.acquire({
      owner: {
        executor: "host-cli",
        principal: "host-cli",
        executionId: crypto.randomUUID(),
        operationKey: createControlRootOperationKey({
          notAfter: deadlineAt,
          nonce: Buffer.alloc(16, 5),
        }),
        operationFingerprint: "a".repeat(64),
        fingerprint: "b".repeat(64),
        deadlineAt,
      },
      ownerKind,
      targets: updated.file.plan.serviceIds,
    });
  }
  const stale = () => {
    mkdirSync(dirname(statusPath()), { recursive: true });
    writeFileSync(statusPath(), JSON.stringify({ state: "updating" }));
  };

  it("repairs a host attempt's stale status from the outcome it recorded", async () => {
    writeHostAttempt({ mode: "finish" });
    updated.helperExits({ outcome: "committed", committedRevisionId: helperRevision });
    stale();
    updated.docker.calls.length = 0;
    await observe();
    expect(status()).toMatchObject({
      state: "none",
      outcome: "committed",
      updatedAt: services.readReleaseProgress(updated.infraDir, updated.updateId())?.updatedAt,
    });
    // Nothing is launched, stopped or removed for a host attempt.
    expect(updated.docker.calls).toEqual([]);
    expect(updated.leases.listSync()).toEqual([]);
  });

  it.each(["release.apply", "release.finish", "release.revert"] as const)(
    "defers to a release root that holds admission before it writes its attempt (%s)",
    async (kind) => {
      writeHostAttempt({ mode: "finish" });
      updated.helperExits({ outcome: "unknown" });
      stale();
      const root = await holdHostRoot(kind);
      await observe();
      expect(status()).toEqual({ state: "updating" });
      expect(updated.leases.readSync(root.leaseId)).toMatchObject({ state: "held" });
    },
  );

  it("leaves a newer host attempt's updating status intact", async () => {
    writeHostAttempt({ mode: "finish" });
    updated.helperExits({ outcome: "unknown" });
    writeHostAttempt({ mode: "finish" });
    stale();
    await observe();
    expect(status()).toEqual({ state: "updating" });
  });

  it("leaves an attempt the agent launched to the maintenance that launched it", async () => {
    writeHostAttempt({ mode: "resolve", launchedBy: "ops-agent", leaseId: updated.leaseId });
    updated.helperExits({ outcome: "unknown" });
    stale();
    updated.docker.calls.length = 0;
    await observe();
    expect(status()).toEqual({ state: "updating" });
    expect(updated.docker.calls).toEqual([]);
  });
});
