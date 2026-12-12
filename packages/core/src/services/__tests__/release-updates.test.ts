import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ReleaseOutcome } from "../../ops/release-helper-records";
import {
  listReleaseAttempts,
  listReleaseUpdates,
  newestReleaseAttempt,
  nextAttemptNumber,
  openReleaseUpdate,
  pruneReleaseUpdates,
  ReleaseUpdateUnreadableError,
  readLastReleaseUpdate,
  readReleaseProgress,
  readReleaseRecord,
  readReleaseUpdate,
  releaseHelperContainerRunning,
  releaseHelperRunning,
  releasePlanDirectory,
  releaseUpdateDirectory,
  releaseUpdateGenerations,
  releaseUpdateOfMaintenance,
  releaseUpdatesDirectory,
  writeLauncherOutcome,
  writeReleaseRecordAtomically,
} from "../release-updates";

const fixtures = new URL("../../ops/__fixtures__/release-helper-v1/", import.meta.url);
const fixture = (name: string) => JSON.parse(readFileSync(new URL(name, fixtures), "utf8"));

let infraDir: string;
const roots: string[] = [];
beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "openmapx-release-updates-"));
  roots.push(root);
  infraDir = join(root, "infra", "docker");
  mkdirSync(infraDir, { recursive: true });
});
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const u1 = "0b7f8a1e-2d4c-4b6a-9e3f-1a2b3c4d5e6f";
const a1 = "1c8e9b2f-3e5d-4c7b-8f4a-2b3c4d5e6f70";
const a2 = "2d9fac30-4f6e-4d8c-9a5b-3c4d5e6f7081";

function file(updateId: string, name: string): string {
  return join(releaseUpdateDirectory(infraDir, updateId), name);
}

function progress(
  outcome: ReleaseOutcome | null,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    ...fixture("progress-committed.json"),
    attemptId: a1,
    outcome,
    phase: outcome ?? "replacing",
    ...overrides,
  };
}

function writeUpdateFile(updateId: string, overrides: Record<string, unknown> = {}): void {
  const base = fixture("update.json");
  writeReleaseRecordAtomically(file(updateId, "update.json"), {
    ...base,
    updateId,
    from: { ...base.from, releaseId: "v1.0.0" },
    to: { ...base.to, releaseId: "v1.1.0" },
    ...overrides,
  });
}

function writeAttemptFile(updateId: string, n: number, overrides: Record<string, unknown>): void {
  writeReleaseRecordAtomically(file(updateId, `attempt-${n}.json`), {
    ...fixture("attempt-apply.json"),
    updateId,
    mode: n === 1 ? "apply" : "resolve",
    ...overrides,
  });
}

function writeProgress(updateId: string, value: Record<string, unknown>): void {
  writeReleaseRecordAtomically(file(updateId, "progress.json"), { ...value, updateId });
}

/** An update with its first attempt, and the attempt's progress when one is given. */
function writeUpdate(
  updateId: string,
  value: Record<string, unknown> | null,
  createdAt = "2026-12-01T05:00:00.000Z",
): void {
  writeUpdateFile(updateId, { createdAt });
  writeAttemptFile(updateId, 1, { attemptId: a1 });
  if (value) writeProgress(updateId, value);
}

/** A later attempt with its progress. */
function writeAttempt(updateId: string, n: number, value: Record<string, unknown>): void {
  const attemptId = randomUUID();
  writeAttemptFile(updateId, n, { attemptId });
  writeProgress(updateId, { ...value, attemptId });
}

describe("release update records", () => {
  it("keeps the records owner-only under the agent's state directory", () => {
    writeUpdate(u1, progress("partial"));
    expect(releaseUpdatesDirectory(infraDir)).toBe(
      join(infraDir, "state/ops-agent/release-updates"),
    );
    expect(statSync(releaseUpdateDirectory(infraDir, u1)).mode & 0o777).toBe(0o700);
    expect(statSync(file(u1, "update.json")).mode & 0o777).toBe(0o600);
    expect(readReleaseUpdate(infraDir, u1)).toMatchObject({
      updateId: u1,
      backupId: "pre-update-0193",
    });
    expect(newestReleaseAttempt(infraDir, u1)).toMatchObject({ attemptId: a1 });
    expect(nextAttemptNumber(infraDir, u1)).toBe(2);
    expect(readReleaseProgress(infraDir, u1)).toMatchObject({ outcome: "partial" });
  });

  it("writes only known fields and refuses a record beyond its bounds", () => {
    writeUpdateFile(u1, { later: 1 });
    expect(readFileSync(file(u1, "update.json"), "utf8")).not.toContain("later");
    expect(() => writeProgress(u1, progress("partial", { message: "m".repeat(1025) }))).toThrow();
    expect(() =>
      writeReleaseRecordAtomically(file(u1, "plan.json"), {
        version: 1,
        images: ["busybox:latest"],
        recreate: [],
      }),
    ).toThrow();
    expect(() => writeReleaseRecordAtomically(file(u1, "notes.json"), {})).toThrow();
    expect(existsSync(file(u1, "progress.json"))).toBe(false);
    expect(existsSync(file(u1, "plan.json"))).toBe(false);
  });

  it("refuses a symbolic link and a file with more than one link", () => {
    writeUpdate(u1, null);
    const update = file(u1, "update.json");
    linkSync(update, join(infraDir, "second-link.json"));
    expect(() => readReleaseUpdate(infraDir, u1)).toThrow();
    rmSync(join(infraDir, "second-link.json"));
    expect(readReleaseUpdate(infraDir, u1).updateId).toBe(u1);
    rmSync(file(u1, "progress.json"), { force: true });
    symlinkSync(update, file(u1, "progress.json"));
    expect(() => readReleaseProgress(infraDir, u1)).toThrow();
  });

  it("refuses an update record filed under another update's directory", () => {
    writeUpdate(u1, null);
    const other = randomUUID();
    writeUpdateFile(other, { updateId: u1 });
    expect(() => readReleaseUpdate(infraDir, other)).toThrow();
  });

  it("lists updates newest first and skips an unreadable one", () => {
    const older = randomUUID();
    writeUpdate(older, null, "2026-11-01T00:00:00.000Z");
    writeUpdate(u1, null, "2026-12-01T00:00:00.000Z");
    const broken = randomUUID();
    mkdirSync(releaseUpdateDirectory(infraDir, broken), { mode: 0o700 });
    expect(listReleaseUpdates(infraDir).map((update) => update.updateId)).toEqual([u1, older]);
  });
});

describe("open release update", () => {
  it("treats a partial or unknown newest attempt as open, and a committed one as closed", () => {
    writeUpdate(u1, progress("partial"));
    expect(openReleaseUpdate(infraDir)?.reason).toBe("partial");
    writeAttempt(u1, 2, progress("unknown"));
    expect(openReleaseUpdate(infraDir)?.reason).toBe("unknown");
    writeAttempt(u1, 3, progress("reverted"));
    expect(openReleaseUpdate(infraDir)).toBeNull();
    writeAttempt(u1, 4, progress("committed"));
    expect(openReleaseUpdate(infraDir)).toBeNull();
  });

  it("finds no open update without records", () => {
    expect(openReleaseUpdate(infraDir)).toBeNull();
  });

  it("refuses to decide when an update record cannot be read, rather than use an older one", () => {
    const older = randomUUID();
    writeUpdate(older, progress("committed"), "2026-11-01T00:00:00.000Z");
    writeUpdate(u1, progress("partial"));
    writeFileSync(file(u1, "update.json"), "{", { mode: 0o600 });
    expect(() => openReleaseUpdate(infraDir)).toThrow(ReleaseUpdateUnreadableError);
  });

  it("ignores an update directory in which nothing was recorded yet", () => {
    writeUpdate(u1, progress("committed"));
    mkdirSync(releaseUpdateDirectory(infraDir, randomUUID()), { mode: 0o700 });
    expect(openReleaseUpdate(infraDir)).toBeNull();
  });

  it("treats an attempt without an outcome as open only when no helper runs", () => {
    writeUpdate(u1, progress(null));
    expect(openReleaseUpdate(infraDir, { helperRunning: () => true })).toBeNull();
    expect(openReleaseUpdate(infraDir, { helperRunning: () => false })?.reason).toBe("no-outcome");
    expect(openReleaseUpdate(infraDir)?.reason).toBe("no-outcome");
  });

  it("counts a running helper only when it runs an attempt of the update", () => {
    writeUpdate(u1, progress(null));
    writeAttemptFile(u1, 2, { attemptId: a2 });
    expect(listReleaseAttempts(infraDir, u1).map((attempt) => attempt.attemptId)).toEqual([a1, a2]);
    expect(releaseHelperRunning(infraDir, u1, [a2])).toBe(true);
    // A plan-mode helper, or one of another update, names none of its attempts.
    expect(releaseHelperRunning(infraDir, u1, [randomUUID()])).toBe(false);
    expect(releaseHelperRunning(infraDir, u1, [])).toBe(false);
    const helperRunning = (updateId: string) => releaseHelperRunning(infraDir, updateId, [a1]);
    expect(openReleaseUpdate(infraDir, { helperRunning })).toBeNull();
  });

  it("counts a restarting helper container as running and an exited or created one as not", () => {
    expect(releaseHelperContainerRunning("running")).toBe(true);
    expect(releaseHelperContainerRunning("restarting")).toBe(true);
    expect(releaseHelperContainerRunning("exited")).toBe(false);
    expect(releaseHelperContainerRunning("created")).toBe(false);
  });

  it("finds a maintenance's update and refuses to say it has none while a record cannot be read", () => {
    const maintenanceId = randomUUID();
    expect(releaseUpdateOfMaintenance(infraDir, maintenanceId)).toBeNull();
    writeUpdate(u1, null);
    expect(releaseUpdateOfMaintenance(infraDir, maintenanceId)).toBeNull();
    const own = randomUUID();
    writeUpdateFile(own, { maintenanceId });
    expect(releaseUpdateOfMaintenance(infraDir, maintenanceId)).toBe(own);
    writeFileSync(file(u1, "update.json"), "{", { mode: 0o600 });
    // A readable record of the maintenance decides; an unreadable one might otherwise be it.
    expect(releaseUpdateOfMaintenance(infraDir, maintenanceId)).toBe(own);
    expect(() => releaseUpdateOfMaintenance(infraDir, randomUUID())).toThrow(
      ReleaseUpdateUnreadableError,
    );
  });

  it("does not count a partial of attempt 1 as the outcome of attempt 2", () => {
    writeUpdate(u1, progress("partial", { attemptId: a1 }));
    writeAttemptFile(u1, 2, { attemptId: a2 });
    expect(openReleaseUpdate(infraDir, { helperRunning: () => true })).toBeNull();
    expect(openReleaseUpdate(infraDir, { helperRunning: () => false })?.reason).toBe("no-outcome");
  });

  it("refuses a stale launcher outcome after a newer attempt", () => {
    writeUpdate(u1, progress("partial"));
    writeAttemptFile(u1, 2, { attemptId: a2 });
    expect(() =>
      writeLauncherOutcome(infraDir, {
        updateId: u1,
        attemptId: a1,
        outcome: "unknown",
        message: "stale",
      }),
    ).toThrow(/newest/);
    expect(readReleaseProgress(infraDir, u1)?.outcome).toBe("partial");
    expect(existsSync(join(infraDir, "state/web/update-status.json"))).toBe(false);
  });

  it("closes an update whose launch failed after writeLauncherOutcome(contained)", () => {
    writeUpdate(u1, null);
    writeLauncherOutcome(infraDir, {
      updateId: u1,
      attemptId: a1,
      outcome: "contained",
      message: "docker run failed",
    });
    expect(openReleaseUpdate(infraDir)).toBeNull();
    expect(readReleaseProgress(infraDir, u1)).toMatchObject({
      attemptId: a1,
      phase: "launcher",
      outcome: "contained",
      message: "docker run failed",
    });
  });

  it("keeps what the helper recorded when the launcher records unknown, and bounds its message", () => {
    writeUpdate(u1, progress(null));
    writeAttemptFile(u1, 2, { attemptId: a2 });
    writeLauncherOutcome(infraDir, {
      updateId: u1,
      attemptId: a2,
      outcome: "unknown",
      message: "é".repeat(2000),
    });
    const recorded = readReleaseProgress(infraDir, u1);
    expect(recorded).toMatchObject({
      attemptId: a2,
      outcome: "unknown",
      committedRevisionId: fixture("progress-committed.json").committedRevisionId,
    });
    expect(Buffer.byteLength(recorded?.message ?? "")).toBeLessThanOrEqual(1024);
    expect(openReleaseUpdate(infraDir)?.reason).toBe("unknown");
  });

  it("keeps the newest 16 updates and every open one", () => {
    const ids: string[] = [];
    for (let index = 0; index < 20; index += 1) {
      const updateId = randomUUID();
      ids.push(updateId);
      const createdAt = new Date(Date.UTC(2026, 10, 1 + index)).toISOString();
      writeUpdate(updateId, progress(index === 2 ? "partial" : "committed"), createdAt);
    }
    pruneReleaseUpdates(infraDir);
    const left = readdirSync(releaseUpdatesDirectory(infraDir)).sort();
    expect(left).toHaveLength(17);
    expect(left).toEqual([ids[2], ...ids.slice(4)].sort());
  });

  it("names the generations of the newest update while it is open or cannot be decided", () => {
    const committed = fixture("progress-committed.json").committedRevisionId;
    const from = fixture("update.json").from.revisionId;
    expect(releaseUpdateGenerations(infraDir)).toEqual([]);
    writeUpdate(u1, progress("committed"));
    expect(releaseUpdateGenerations(infraDir)).toEqual([]);
    writeProgress(u1, progress("partial"));
    expect(releaseUpdateGenerations(infraDir)).toEqual([from, committed]);
    writeFileSync(file(u1, "attempt-1.json"), "{", { mode: 0o600 });
    expect(releaseUpdateGenerations(infraDir)).toEqual([from, committed]);
    writeAttemptFile(u1, 1, { attemptId: a1 });
    writeFileSync(file(u1, "progress.json"), "{", { mode: 0o600 });
    expect(releaseUpdateGenerations(infraDir)).toEqual([from]);
    writeFileSync(file(u1, "update.json"), "{", { mode: 0o600 });
    expect(releaseUpdateGenerations(infraDir)).toBeNull();
  });

  it("reads the last update for the offline report", () => {
    writeUpdate(u1, progress("partial"));
    expect(readLastReleaseUpdate(infraDir)).toMatchObject({
      updateId: u1,
      fromRelease: "v1.0.0",
      toRelease: "v1.1.0",
      outcome: "partial",
      phase: "partial",
    });
  });

  it("reports no last update without records", () => {
    expect(readLastReleaseUpdate(infraDir)).toBeNull();
  });
});

describe("plan records", () => {
  const plan = fixture("attempt-plan.json");
  const hex = plan.to.manifestDigest.slice("sha256:".length);

  it("keeps a plan's attempt and plan.json under its candidate's canonical digest", () => {
    expect(releasePlanDirectory(infraDir, plan.to.manifestDigest)).toBe(
      join(releaseUpdatesDirectory(infraDir), "plans", hex),
    );
    expect(releasePlanDirectory(infraDir, hex)).toBe(
      releasePlanDirectory(infraDir, plan.to.manifestDigest),
    );
    expect(() => releasePlanDirectory(infraDir, "sha256:../x")).toThrow();
  });

  it("reads a record by its file name and refuses an unsupported version or a group-readable file", () => {
    const path = join(releasePlanDirectory(infraDir, hex), "attempt.json");
    writeReleaseRecordAtomically(path, plan);
    expect(readReleaseRecord(path)).toEqual(plan);
    writeFileSync(path, JSON.stringify({ ...plan, version: 2 }), { mode: 0o600 });
    expect(() => readReleaseRecord(path)).toThrow();
    writeReleaseRecordAtomically(path, plan);
    chmodSync(path, 0o640);
    expect(() => readReleaseRecord(path)).toThrow();
  });
});
