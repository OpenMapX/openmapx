import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { agentStoreLeases } from "@openmapx/core/build-artifacts";
import {
  createControlRootOperationKey,
  parseOpsResult,
  parseReceivedOpsResult,
  type ReleaseOutcome,
} from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MONITORING_READ_KINDS, RELEASE_RECOVERY_READ_KINDS } from "./admission";
import { observeHostReleaseAttempts } from "./release-launcher";
import { releaseRootHolds } from "./release-root-notes";
import { type ReleaseStatusDeps, releaseStatus } from "./release-status-runtime";
import { OpsExecutionFailure } from "./runtime";

const fixtures = new URL(
  "../../../packages/core/src/ops/__fixtures__/release-helper-v1/",
  import.meta.url,
);
const fixture = (name: string) => JSON.parse(readFileSync(new URL(name, fixtures), "utf8"));

const u1 = "0b7f8a1e-2d4c-4b6a-9e3f-1a2b3c4d5e6f";
const u2 = "1a7f8a1e-2d4c-4b6a-9e3f-1a2b3c4d5e6f";
const a1 = "1c8e9b2f-3e5d-4c7b-8f4a-2b3c4d5e6f70";
const m1 = "63ffd66e-b614-48ed-9549-b87b64cfd4a8";

let root: string;
let infraDir: string;
let running: string[];
let hardlinks: Map<string, "unchanged" | "applied" | "failed" | null>;
let dockerFails: boolean;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omx-release-status-"));
  infraDir = join(root, "infra", "docker");
  mkdirSync(infraDir, { recursive: true });
  running = [];
  hardlinks = new Map();
  dockerFails = false;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const deps = (): ReleaseStatusDeps => ({
  infraDir,
  hostLease: () => undefined,
  releaseLeaseHeld: () => false,
  launcherRunning: async () => {
    throw Error("unexpected lookup");
  },
  runningHelperAttempts: async () => {
    if (dockerFails) throw Error("docker is unavailable");
    return running;
  },
  maintenanceHardlinks: (maintenanceId) => hardlinks.get(maintenanceId),
});

const status = (operation: { updateId?: string } = {}) =>
  releaseStatus(deps(), { kind: "release.status", ...operation }, AbortSignal.timeout(5000));

const file = (updateId: string, name: string) =>
  join(services.releaseUpdateDirectory(infraDir, updateId), name);

function progress(outcome: ReleaseOutcome | null): Record<string, unknown> {
  return { ...fixture("progress-partial-later.json"), attemptId: a1, outcome };
}

/** An update with one attempt, and the attempt's progress when one is given. */
function writeUpdate(
  updateId: string,
  value: Record<string, unknown> | null,
  createdAt = "2026-12-01T05:00:00.000Z",
): void {
  services.writeReleaseRecordAtomically(file(updateId, "update.json"), {
    ...fixture("update.json"),
    updateId,
    maintenanceId: m1,
    createdAt,
  });
  services.writeReleaseRecordAtomically(file(updateId, "attempt-1.json"), {
    ...fixture("attempt-apply.json"),
    updateId,
    attemptId: a1,
  });
  // Written as a later helper would, with fields this release does not know.
  if (value)
    writeFileSync(file(updateId, "progress.json"), JSON.stringify({ ...value, updateId }), {
      mode: 0o600,
    });
}

/** Commits a current generation with one service and the given engine holds. */
function commitGeneration(holds: services.EngineHold[]) {
  return services.commitConfigurationGeneration({
    infraDir,
    services: [
      {
        manifest: {
          id: "postgis",
          name: "postgis",
          version: "1.0.0",
          quality: "built-in",
          container: { image: "example/postgis", tag: "18" },
        },
        directory: "/trusted/services/postgis",
        isBuiltIn: true,
        enabled: true,
      },
    ],
    input: {
      domain: "maps.example.test",
      selectedRoots: ["postgis"],
      serviceConfigs: [],
      serviceSecrets: [],
    },
    release: null,
    engineHolds: holds,
  });
}

function maintenanceRelease(value: { hardlinks: "unchanged" | "applied" | "failed" | null }) {
  hardlinks.set(m1, value.hardlinks);
}

describe("release.status", () => {
  it.each([false, true])(
    "reports a held release lease before publication (previous update %s)",
    async (previous) => {
      if (previous) writeUpdate(u1, progress("committed"));
      const result = await releaseStatus(
        { ...deps(), releaseLeaseHeld: () => true },
        { kind: "release.status" },
        AbortSignal.timeout(5000),
      );
      expect(
        parseReceivedOpsResult("release.status", parseOpsResult("release.status", result)),
      ).toMatchObject({
        open: false,
        releaseLeaseHeld: true,
      });
      expect(result.update?.updateId ?? null).toBe(previous ? u1 : null);
      expect(result).not.toHaveProperty("hostAttempt");
    },
  );

  it("fails closed if the release lease cannot be read", async () => {
    await expect(
      releaseStatus(
        {
          ...deps(),
          releaseLeaseHeld: () => {
            throw Error("unreadable lease");
          },
        },
        { kind: "release.status" },
        AbortSignal.timeout(5000),
      ),
    ).rejects.toMatchObject({ errorClass: "recovery_required" });
  });

  it.each([
    [true, null, "running"],
    [false, null, "stopped"],
    [true, "committed", "running"],
    [false, "committed", "stopped"],
    [undefined, "committed", "unverified"],
  ] as const)(
    "checks the host launcher (%s) even after outcome %s",
    async (live, outcome, expected) => {
      writeUpdate(u1, progress(outcome));
      const host = {
        ...fixture("attempt-apply.json"),
        attemptId: a1,
        updateId: u1,
        leaseChild: null,
        launchedBy: "host-cli",
        launcherContainerId: "a".repeat(64),
      };
      services.writeReleaseRecordAtomically(file(u1, "attempt-1.json"), host);
      const result = await releaseStatus(
        {
          ...deps(),
          hostLease: (id) => {
            expect(id).toBe(host.leaseId);
            return {
              ownerKind: "release.apply",
              owner: {
                executor: "host-cli",
                principal: "host-cli",
                deadlineAt: Date.parse(host.deadlineAt),
              },
            };
          },
          launcherRunning: async (id) => {
            expect(id).toBe(host.launcherContainerId);
            return live;
          },
        },
        { kind: "release.status" },
        AbortSignal.timeout(5000),
      );
      // Keep the open guard for other operations even while Admin displays progress.
      expect(
        parseReceivedOpsResult("release.status", parseOpsResult("release.status", result)),
      ).toMatchObject({
        open: outcome === null,
        hostAttempt: expected,
      });
    },
  );
  it.each(["wrong lease", "wrong deadline", "other owner", "released", "outside launcher"])(
    "does not mistake %s for a running host attempt",
    async (reason) => {
      writeUpdate(u1, progress(null));
      const host = {
        ...fixture("attempt-apply.json"),
        attemptId: a1,
        updateId: u1,
        leaseChild: null,
        launchedBy: "host-cli",
        launcherContainerId: reason === "outside launcher" ? null : "b".repeat(64),
      };
      services.writeReleaseRecordAtomically(file(u1, "attempt-1.json"), host);
      const result = await releaseStatus(
        {
          ...deps(),
          hostLease: () =>
            reason === "released"
              ? undefined
              : {
                  ownerKind: reason === "wrong lease" ? "release.revert" : "release.apply",
                  owner: {
                    executor: reason === "other owner" ? "ops-agent" : "host-cli",
                    principal: "host-cli",
                    deadlineAt: Date.parse(host.deadlineAt) + (reason === "wrong deadline" ? 1 : 0),
                  },
                },
          launcherRunning: async () => {
            throw Error("unexpected lookup");
          },
        },
        { kind: "release.status" },
        AbortSignal.timeout(5000),
      );
      expect(result.open).toBe(true);
      expect(result.hostAttempt).toBe(reason === "outside launcher" ? "unverified" : undefined);
    },
  );

  it.each([false, true])(
    "rechecks the host lease and newest open update after a launcher exits (new update %s)",
    async (next) => {
      writeUpdate(u1, progress("committed"));
      const host = {
        ...fixture("attempt-apply.json"),
        attemptId: a1,
        updateId: u1,
        leaseChild: null,
        launchedBy: "host-cli",
        launcherContainerId: "a".repeat(64),
      };
      services.writeReleaseRecordAtomically(file(u1, "attempt-1.json"), host);
      let held = true;
      const result = await releaseStatus(
        {
          ...deps(),
          hostLease: () =>
            held
              ? {
                  ownerKind: "release.apply",
                  owner: {
                    executor: "host-cli",
                    principal: "host-cli",
                    deadlineAt: Date.parse(host.deadlineAt),
                  },
                }
              : undefined,
          launcherRunning: async () => {
            held = false;
            if (next) writeUpdate(u2, progress("partial"), "2026-12-03T05:00:00.000Z");
            return false;
          },
        },
        { kind: "release.status" },
        AbortSignal.timeout(5000),
      );
      expect(result).not.toHaveProperty("hostAttempt");
      expect(result).toMatchObject({
        open: next,
        update: { updateId: next ? u2 : u1 },
        progress: { outcome: next ? "partial" : "committed" },
      });
    },
  );

  it("reports when only continuing the revert is allowed", async () => {
    writeUpdate(u1, { ...progress("unknown"), phase: "revert-restored" });
    const result = await status();
    expect(parseOpsResult("release.status", result)).toMatchObject({
      open: true,
      revertRequired: true,
    });
  });

  it("returns { update: null } without any update record", async () => {
    await expect(status({})).resolves.toEqual({ update: null, progress: null, open: false });
  });

  it("returns the newest update without its manifest, its progress, open and the settle's hardlink result", async () => {
    writeUpdate(u1, progress("partial"));
    maintenanceRelease({ hardlinks: "failed" });
    const result = await status({});
    expect(result.update?.to).not.toHaveProperty("manifest");
    expect(result).toMatchObject({
      update: { updateId: u1, to: { releaseId: "v1.0.1" } },
      progress: { outcome: "partial" },
      open: true,
      hardlinks: "failed",
    });
    expect(result.progress?.services[0]).not.toHaveProperty("restartCount");
    expect(result.progress?.fingerprintBefore?.extensionMigrations).not.toHaveProperty("checksum");
    expect(result.progress).not.toHaveProperty("queueDrain");
    expect(parseOpsResult("release.status", result)).toEqual(result);
  });

  it("reports a committed update as closed, and an update without an outcome as open only while no helper of it runs", async () => {
    writeUpdate(u1, progress("committed"));
    await expect(status()).resolves.toMatchObject({ open: false });
    rmSync(file(u1, "progress.json"));
    await expect(status()).resolves.toMatchObject({ progress: null, open: true });
    running = [a1];
    await expect(status()).resolves.toMatchObject({ open: false });
  });

  it("reports a named update, which is open only when it is the open one", async () => {
    writeUpdate(u1, progress("partial"), "2026-12-01T05:00:00.000Z");
    await expect(status({ updateId: u1 })).resolves.toMatchObject({
      update: { updateId: u1 },
      open: true,
    });
    writeUpdate(u2, progress("committed"), "2026-12-02T05:00:00.000Z");
    await expect(status()).resolves.toMatchObject({ update: { updateId: u2 }, open: false });
    await expect(status({ updateId: u1 })).resolves.toMatchObject({
      update: { updateId: u1 },
      open: false,
    });
    await expect(status({ updateId: "2b7f8a1e-2d4c-4b6a-9e3f-1a2b3c4d5e6f" })).resolves.toEqual({
      update: null,
      progress: null,
      open: false,
    });
  });

  it("leaves hardlinks out when the maintenance cannot be read, and reports null before the settle", async () => {
    writeUpdate(u1, progress("committed"));
    await expect(status()).resolves.not.toHaveProperty("hardlinks");
    maintenanceRelease({ hardlinks: null });
    await expect(status()).resolves.toMatchObject({ hardlinks: null });
  });

  it("reports the update's held roots and those whose update is not known, and nothing without any", async () => {
    writeUpdate(u1, progress("partial"));
    await expect(status()).resolves.not.toHaveProperty("heldRoots");
    const since = "2026-12-08T10:00:00.000Z";
    const note = (leaseId: string, updateId: string | null, held: boolean) => ({
      version: 1 as const,
      leaseId,
      updateId,
      held: held ? { reason: "attempts_unreadable" as const, since } : null,
      links: null,
    });
    const notes = [
      note("2b8e9b2f-3e5d-4c7b-8f4a-2b3c4d5e6f71", u1, true),
      note("3b8e9b2f-3e5d-4c7b-8f4a-2b3c4d5e6f72", null, true),
      note("4b8e9b2f-3e5d-4c7b-8f4a-2b3c4d5e6f73", u2, true),
      note("5b8e9b2f-3e5d-4c7b-8f4a-2b3c4d5e6f74", u1, false),
    ];
    const result = await releaseStatus(
      { ...deps(), rootHolds: (updateId) => releaseRootHolds(notes, updateId) },
      { kind: "release.status" },
      AbortSignal.timeout(5000),
    );
    expect(result.heldRoots).toEqual([
      { leaseId: "2b8e9b2f-3e5d-4c7b-8f4a-2b3c4d5e6f71", reason: "attempts_unreadable", since },
      { leaseId: "3b8e9b2f-3e5d-4c7b-8f4a-2b3c4d5e6f72", reason: "attempts_unreadable", since },
    ]);
    // The agent's own result check accepts it, and an API reads it.
    expect(parseOpsResult("release.status", result)).toEqual(result);
    expect(parseReceivedOpsResult("release.status", result).heldRoots).toEqual(result.heldRoots);
  });

  it("reports the current generation's engine holds, and no field without holds", async () => {
    const currentPostgisImage = `ghcr.io/baosystems/postgis:18-3.6@sha256:${"d".repeat(64)}`;
    const hold = {
      serviceId: "postgis",
      imageMajor: 19,
      foundMajors: [18],
      heldImage: currentPostgisImage,
    };
    const writeEngineHolds = commitGeneration;
    await expect(status({})).resolves.not.toHaveProperty("engineHolds");
    await writeEngineHolds([]);
    await expect(status({})).resolves.not.toHaveProperty("engineHolds");
    await writeEngineHolds([hold]);
    await expect(status({})).resolves.toMatchObject({ engineHolds: [hold] });
    writeUpdate(u1, progress("committed"));
    const result = await status();
    expect(result).toMatchObject({ engineHolds: [hold] });
    expect(parseOpsResult("release.status", result)).toEqual(result);
  });

  it("reports whether .env differs from the current generation's environment record", async () => {
    writeFileSync(join(infraDir, ".env"), "DOMAIN=maps.example.test\n", { mode: 0o600 });
    await expect(status({})).resolves.not.toHaveProperty("environmentChanged");
    await commitGeneration([]);
    await expect(status({})).resolves.toMatchObject({ environmentChanged: false });
    appendFileSync(join(infraDir, ".env"), "NEW_VAR=1\n");
    await expect(status({})).resolves.toMatchObject({ environmentChanged: true });
    writeUpdate(u1, progress("partial"));
    const result = await status();
    expect(result).toMatchObject({ open: true, environmentChanged: true });
    expect(parseOpsResult("release.status", result)).toEqual(result);
  });

  it("compares .env with the open update's starting generation for a revert", async () => {
    writeFileSync(join(infraDir, ".env"), "DOMAIN=maps.example.test\n", { mode: 0o600 });
    await commitGeneration([]);
    const before = services.currentConfigurationGeneration(infraDir);
    if (!before) throw new Error("no current generation");
    // `.env` edited, then applied with another configuration: the current
    // generation records the edit, the one a revert returns to does not.
    appendFileSync(join(infraDir, ".env"), "NEW_VAR=1\n");
    await commitGeneration([
      { serviceId: "postgis", imageMajor: 19, foundMajors: [18], heldImage: "example/postgis:18" },
    ]);
    expect(services.currentConfigurationGeneration(infraDir)).not.toBe(before);
    writeUpdate(u1, progress("partial"));
    const record = fixture("update.json");
    services.writeReleaseRecordAtomically(file(u1, "update.json"), {
      ...record,
      updateId: u1,
      maintenanceId: m1,
      from: { ...record.from, revisionId: before },
    });
    const open = await status();
    expect(open).toMatchObject({
      open: true,
      environmentChanged: false,
      revertEnvironmentChanged: true,
      revertVariableNames: { added: ["NEW_VAR"], removed: [] },
    });
    expect(parseOpsResult("release.status", open)).toEqual(open);
    // Name lists must never crowd out the status itself on the agent transport.
    appendFileSync(join(infraDir, ".env"), `LONG_${"A".repeat(32_768)}=1\n`);
    const oversized = await status();
    expect(oversized).toMatchObject({ revertEnvironmentChanged: true });
    expect(oversized).not.toHaveProperty("revertVariableNames");
    // Not open: nothing to revert, so nothing to compare.
    writeFileSync(
      file(u1, "progress.json"),
      JSON.stringify({ ...progress("committed"), updateId: u1 }),
    );
    await expect(status()).resolves.not.toHaveProperty("revertEnvironmentChanged");
  });

  it("leaves revertEnvironmentChanged out when the starting generation's record cannot be read", async () => {
    await commitGeneration([]);
    writeUpdate(u1, progress("partial"));
    const result = await status();
    expect(result).toMatchObject({ open: true });
    expect(result).not.toHaveProperty("revertEnvironmentChanged");
  });

  it("leaves environmentChanged out when the generation's environment record cannot be read", async () => {
    await commitGeneration([]);
    const revisionId = services.currentConfigurationGeneration(infraDir);
    if (!revisionId) throw new Error("no current generation");
    const record = join(
      dirname(services.configurationGenerationComposeFile(infraDir, revisionId)),
      "env.json",
    );
    chmodSync(record, 0o600);
    writeFileSync(record, "{");
    const result = await status({});
    expect(result).not.toHaveProperty("environmentChanged");
    expect(result).toMatchObject({ update: null, open: false });
  });

  it("fails as needing recovery when an update record cannot be read", async () => {
    writeUpdate(u1, progress("partial"));
    writeFileSync(file(u1, "update.json"), "{", { mode: 0o600 });
    await expect(status()).rejects.toMatchObject({ errorClass: "recovery_required" });
    await expect(status()).rejects.toBeInstanceOf(OpsExecutionFailure);
  });

  it("fails as needing recovery when Docker cannot tell whether a helper runs", async () => {
    writeUpdate(u1, null);
    dockerFails = true;
    await expect(status()).rejects.toMatchObject({ errorClass: "recovery_required" });
  });

  it("is admitted while a handoff is pending and during release recovery, as a monitoring read", () => {
    expect(RELEASE_RECOVERY_READ_KINDS).toContain("release.status");
    expect(MONITORING_READ_KINDS).toContain("release.status");
  });
});

describe("publishing the status of the host's release attempts", () => {
  beforeEach(() => {
    mkdirSync(join(infraDir, "data"), { recursive: true });
    writeUpdate(u1, null);
  });
  function hostAttempt(outcome: ReleaseOutcome | null, launchedBy = "host-cli") {
    const attemptId = crypto.randomUUID();
    const number = services.nextAttemptNumber(infraDir, u1);
    services.writeReleaseRecordAtomically(file(u1, `attempt-${number}.json`), {
      ...fixture("attempt-apply.json"),
      updateId: u1,
      attemptId,
      mode: launchedBy === "host-cli" ? "finish" : "resolve",
      launchedBy,
      leaseId: crypto.randomUUID(),
      leaseChild: null,
      launcherContainerId: null,
    });
    if (outcome)
      services.writeReleaseRecordAtomically(file(u1, "progress.json"), {
        ...progress(outcome),
        updateId: u1,
        attemptId,
      });
    const path = services.updateStatusPath(infraDir);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ state: "updating" }));
  }
  async function observe() {
    await observeHostReleaseAttempts({ infraDir }, AbortSignal.timeout(5000));
    return JSON.parse(readFileSync(services.updateStatusPath(infraDir), "utf8"));
  }
  it("repairs stale status from the latest outcome", async () => {
    hostAttempt("committed");
    expect(await observe()).toMatchObject({
      state: "none",
      outcome: "committed",
      updatedAt: services.readReleaseProgress(infraDir, u1)?.updatedAt,
    });
  });
  it.each(["release.apply", "release.finish", "release.revert"])(
    "defers to a newer %s holder before it writes its attempt",
    async (ownerKind) => {
      hostAttempt("unknown");
      const deadlineAt = Date.now() + 3600000;
      const leases = agentStoreLeases(infraDir, "host-cli");
      const root = await leases.acquire({
        ownerKind,
        targets: ["api"],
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
      });
      expect(await observe()).toEqual({ state: "updating" });
      expect(await leases.read(root.leaseId)).toMatchObject({ state: "held" });
    },
  );
  it("leaves a newer attempt's updating status intact", async () => {
    hostAttempt("unknown");
    hostAttempt(null);
    expect(await observe()).toEqual({ state: "updating" });
  });
  it("only observes host attempts", async () => {
    hostAttempt("unknown", "ops-agent");
    expect(await observe()).toEqual({ state: "updating" });
  });
});
