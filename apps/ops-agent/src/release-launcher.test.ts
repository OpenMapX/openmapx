import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { releaseStepKey } from "@openmapx/core/build-artifacts";
import { RELEASE_HELPER_IMAGE_LABEL, RELEASE_HELPER_STOP_GRACE_MS } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
import {
  type RecoveryHost,
  type RecoveryKind,
  recoveryHost,
} from "./__fixtures__/release-recovery";
import { readBackupLabels } from "./administrative-runtime";
import { readMaintenance } from "./maintenance";
import {
  launchReleaseAttempt,
  maintenanceReleaseRoot,
  observeAgentReleaseAttempts,
  observeReleaseAttempt,
  ReleaseAttemptNotStarted,
  settleReleaseAttemptChildren,
} from "./release-launcher";
import { startReleaseRecovery } from "./release-recovery-runtime";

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
    let childrenAtRun: unknown[] = [];
    host.docker.onRun = () => {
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
          name: backupId,
          createdAt: "2026-12-08T10:00:00.000Z",
          scope: "services",
          labels: apiBackupLabels(),
          release: null,
          databaseMigration: null,
          services: [{ id: "postgis", version: "1.0.0", volumes: [] }],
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

describe("observing the attempts a finish or revert launched", () => {
  let recovery: RecoveryHost;
  afterEach(() => {
    recovery.close();
    vi.restoreAllMocks();
  });
  const signal = () => AbortSignal.timeout(5000);
  /** A check of whichever agent runs: the observer keeps nothing between checks. */
  const observe = () => observeAgentReleaseAttempts(recovery.recovery, signal());
  async function launch(kind: RecoveryKind) {
    const root = await recovery.admitRoot(kind);
    const { attemptId } = await startReleaseRecovery(
      recovery.recovery,
      { kind, updateId: recovery.updateId() },
      {
        execution: root.execution,
        lease: { leaseId: root.leaseId, serviceIds: recovery.file.plan.serviceIds },
        signal: signal(),
        emitLog: () => {},
        beginEffect: async () => {},
      },
    );
    return { attemptId, root };
  }
  const attempts = () => services.listReleaseAttempts(recovery.infraDir, recovery.updateId());
  const progress = () => services.readReleaseProgress(recovery.infraDir, recovery.updateId());
  const maintenanceRelease = () =>
    readMaintenance(recovery.installation, maintenanceId).record.release;
  const warn = () => vi.spyOn(console, "warn").mockImplementation(() => undefined);

  it("an agent restarted while an agent-launched revert runs observes it and releases the root after reverted", async () => {
    recovery = await recoveryHost();
    const { attemptId, root } = await launch("release.revert");
    await observe();
    expect(recovery.leases.readSync(root.leaseId)?.state).toBe("held");
    recovery.helperExits({ outcome: "reverted" });
    await observe();
    expect(recovery.leases.readSync(root.leaseId)).toBeUndefined();
    expect(recovery.docker.containers.has(attemptId)).toBe(false);
    expect(recovery.docker.calls).toContainEqual(["rm", `openmapx-release-helper-${attemptId}`]);
  });

  it("an agent-launched revert killed at step 3 is continued by one resolve", async () => {
    recovery = await recoveryHost();
    const { attemptId, root } = await launch("release.revert");
    recovery.helperExits({ outcome: null, phase: "revert-restore" });
    await observe();
    expect(attempts().map((attempt) => attempt.mode)).toEqual(["apply", "revert", "resolve"]);
    expect(attempts().at(-1)).toMatchObject({ leaseId: root.leaseId, launchedBy: "ops-agent" });
    const lease = recovery.leases.readSync(root.leaseId);
    expect(lease?.children.find((child) => child.key === attemptId)?.state).toBe("settled");
    // The resolve ends without an outcome too: no second one; the update's outcome is unknown.
    recovery.helperExits({ outcome: null });
    await observe();
    expect(attempts()).toHaveLength(3);
    expect(progress()).toMatchObject({
      attemptId: attempts().at(-1)?.attemptId,
      outcome: "unknown",
      phase: "launcher",
    });
    expect(recovery.leases.readSync(root.leaseId)).toBeUndefined();
  });

  it("stops an overdue helper and ends its attempt unknown when no resolve fits", async () => {
    warn();
    recovery = await recoveryHost();
    const { attemptId, root } = await launch("release.finish");
    const attempt = attempts().at(-1);
    recovery.clock.now = Date.parse(attempt?.deadlineAt ?? "") + RELEASE_HELPER_STOP_GRACE_MS;
    await observe();
    expect(recovery.docker.calls).toContainEqual([
      "stop",
      "-t",
      "60",
      `openmapx-release-helper-${attemptId}`,
    ]);
    expect(attempts()).toHaveLength(2);
    expect(progress()).toMatchObject({ attemptId, outcome: "unknown" });
    expect(recovery.leases.readSync(root.leaseId)).toBeUndefined();
  });

  it("leaves host-CLI attempts alone", async () => {
    recovery = await recoveryHost();
    recovery.writeAttempt({ mode: "revert", launchedBy: "host-cli" });
    recovery.docker.calls.length = 0;
    await observe();
    expect(recovery.docker.calls).toEqual([]);
  });

  it("leaves the attempts of a maintenance to it", async () => {
    recovery = await recoveryHost();
    recovery.writeAttempt({ mode: "resolve", launchedBy: "ops-agent", leaseId: recovery.leaseId });
    recovery.docker.calls.length = 0;
    await observe();
    expect(recovery.docker.calls).toEqual([]);
  });

  it("launches nothing and keeps the root held while an update record cannot be read", async () => {
    warn();
    recovery = await recoveryHost();
    const { root } = await launch("release.finish");
    recovery.helperExits({ outcome: null });
    const unreadable = services.releaseUpdateDirectory(recovery.infraDir, crypto.randomUUID());
    mkdirSync(unreadable, { mode: 0o700 });
    writeFileSync(join(unreadable, "update.json"), "{", { mode: 0o600 });
    recovery.docker.calls.length = 0;
    await observe();
    expect(recovery.docker.calls).toEqual([]);
    expect(recovery.leases.readSync(root.leaseId)?.state).toBe("held");
  });

  it("applies the data links a partial update owes once its finish committed, exactly once", async () => {
    recovery = await recoveryHost("partial");
    expect(maintenanceRelease()).toMatchObject({ outcome: "partial", hardlinks: null });
    recovery.generation.plans[helperRevision] = [{ source: "osm", target: "planet" }];
    const { root } = await launch("release.finish");
    recovery.helperExits({ outcome: "committed", committedRevisionId: helperRevision });
    await observe();
    expect(recovery.linkCalls).toEqual([{ revisionId: helperRevision, owner: root.execution }]);
    expect(maintenanceRelease()).toMatchObject({ outcome: "partial", hardlinks: "applied" });
    expect(recovery.leases.readSync(root.leaseId)).toBeUndefined();
    await observe();
    expect(recovery.linkCalls).toHaveLength(1);
  });

  it("keeps the finish's root while data-manager is busy and applies the links on a later check", async () => {
    warn();
    recovery = await recoveryHost("partial");
    recovery.generation.plans[helperRevision] = [{ source: "osm", target: "planet" }];
    recovery.linkFailure = { error: Object.assign(Error("busy"), { errorClass: "busy" }) };
    const { root } = await launch("release.finish");
    recovery.helperExits({ outcome: "committed", committedRevisionId: helperRevision });
    await observe();
    expect(maintenanceRelease()?.hardlinks).toBeNull();
    expect(recovery.leases.readSync(root.leaseId)?.state).toBe("held");
    recovery.linkFailure = null;
    await observe();
    expect(recovery.linkCalls).toHaveLength(2);
    expect(maintenanceRelease()?.hardlinks).toBe("applied");
    expect(recovery.leases.readSync(root.leaseId)).toBeUndefined();
  });

  it("records links that did not change as unchanged, without applying them", async () => {
    recovery = await recoveryHost("partial");
    const { root } = await launch("release.finish");
    recovery.helperExits({ outcome: "committed", committedRevisionId: helperRevision });
    await observe();
    expect(recovery.linkCalls).toEqual([]);
    expect(maintenanceRelease()?.hardlinks).toBe("unchanged");
    expect(recovery.leases.readSync(root.leaseId)).toBeUndefined();
  });

  it("applies no links after a revert, nor for a committed update, whose links are its maintenance's", async () => {
    recovery = await recoveryHost("partial");
    recovery.generation.plans[helperRevision] = [{ source: "osm", target: "planet" }];
    await launch("release.revert");
    recovery.helperExits({ outcome: "reverted" });
    await observe();
    expect(recovery.linkCalls).toEqual([]);
    expect(maintenanceRelease()?.hardlinks).toBeNull();
    recovery.close();

    recovery = await recoveryHost("committed");
    expect(maintenanceRelease()).toMatchObject({ outcome: "committed", hardlinks: "unchanged" });
    recovery.generation.plans[helperRevision] = [{ source: "osm", target: "planet" }];
    const root = await recovery.admitRoot("release.finish");
    recovery.writeAttempt({ mode: "finish", launchedBy: "ops-agent", leaseId: root.leaseId });
    recovery.helperExits({ outcome: "committed", committedRevisionId: helperRevision });
    await observe();
    expect(recovery.linkCalls).toEqual([]);
    expect(maintenanceRelease()?.hardlinks).toBe("unchanged");
    expect(recovery.leases.readSync(root.leaseId)).toBeUndefined();
  });
});
