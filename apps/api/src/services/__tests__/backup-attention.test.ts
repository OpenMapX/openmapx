import {
  ATTENTION_KEY_PATTERN,
  type AttentionInput,
  attentionInputSchema,
} from "@openmapx/core/api-contracts";
import { describe, expect, it } from "vitest";
import {
  BACKUP_ATTENTION_SOURCE,
  BACKUPS_ACTION,
  type BackupAttentionInput,
  evaluateBackupAttention,
  newestRestorableInstance,
  readBackupStaleness,
} from "../backup-attention";

const NOW = new Date("2026-12-10T12:00:00.000Z");
const HOUR = 3_600_000;
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * HOUR).toISOString();
const hoursAhead = (hours: number) => new Date(NOW.getTime() + hours * HOUR).toISOString();

type Entry = BackupAttentionInput["inventory"]["backups"][number];
type ScheduledRun = BackupAttentionInput["scheduledRuns"][number];

let counter = 0;
function instance(options: { ageHours: number; expiresInHours?: number }): Entry {
  counter += 1;
  return {
    backupId: `scheduled-${counter}`,
    createdAt: hoursAgo(options.ageHours),
    expiresAt: hoursAhead(options.expiresInHours ?? 30 * 24 - options.ageHours),
    release: null,
    manifestDigest: "a".repeat(64),
    formatVersion: 1,
    scope: "instance",
    labels: { "openmapx.purpose": "scheduled" },
    components: [],
    extensions: [],
    checks: { integrity: null, restoreTest: null },
    restorable: true,
    serviceCount: 1,
    volumeCount: 0,
    totalBytes: 1,
  } as Entry;
}
const unrestorable = (options: { ageHours: number }): Entry => ({
  ...instance(options),
  restorable: false,
});
function corrupt(options: { ageHours: number }): Entry {
  counter += 1;
  return {
    backupId: `broken-${counter}`,
    createdAt: hoursAgo(options.ageHours),
    serviceCount: 0,
    volumeCount: 0,
    totalBytes: 0,
    corrupt: true,
    corruptReason: "unsafe_entry",
  } as Entry;
}
const services = (options: { ageHours: number }): Entry => ({
  ...instance(options),
  scope: "services",
});

const failed = (finishedAt = hoursAgo(1), jobId?: string): ScheduledRun => ({
  status: "failed",
  recoveryRequired: false,
  finishedAt,
  ...(jobId ? { jobId } : {}),
});
const succeeded = (finishedAt = hoursAgo(1)): ScheduledRun => ({
  status: "succeeded",
  recoveryRequired: false,
  finishedAt,
});

interface Overrides {
  scheduleEnabled?: boolean;
  backups?: Entry[];
  newestInstanceAgeHours?: number;
  newestInstanceExpiresInHours?: number;
  retentionDays?: number | null;
  lastPrune?: { at: string; ok: boolean; problems?: string[] } | null;
  scheduledRuns?: ScheduledRun[];
  operationRuns?: Partial<BackupAttentionInput["operationRuns"]>;
  offHost?: Partial<
    Pick<
      BackupAttentionInput,
      "copyRuns" | "targetRun" | "targetId" | "recipients" | "knownTargetIds"
    >
  >;
  now?: Date;
  verify?: Partial<
    Pick<BackupAttentionInput, "restoreTests" | "verifyRuns" | "verifyWeekly" | "monitoredSince">
  >;
}

function evaluate(overrides: Overrides = {}) {
  const backups =
    overrides.backups ??
    (overrides.newestInstanceAgeHours === undefined
      ? [instance({ ageHours: 2 })]
      : [
          instance({
            ageHours: overrides.newestInstanceAgeHours,
            ...(overrides.newestInstanceExpiresInHours === undefined
              ? {}
              : { expiresInHours: overrides.newestInstanceExpiresInHours }),
          }),
        ]);
  return evaluateBackupAttention({
    now: NOW,
    scheduleEnabled: overrides.scheduleEnabled ?? true,
    inventory: {
      backups,
      lastPrune:
        overrides.lastPrune === undefined ? { at: hoursAgo(1), ok: true } : overrides.lastPrune,
      retentionDays: overrides.retentionDays === undefined ? 30 : overrides.retentionDays,
    },
    scheduledRuns: overrides.scheduledRuns ?? [succeeded()],
    operationRuns: {
      create: null,
      restore: null,
      delete: null,
      prune: null,
      ...overrides.operationRuns,
    },
    ...overrides.offHost,
    ...(overrides.now ? { now: overrides.now } : {}),
    ...overrides.verify,
  });
}

function raised(result: { raise: AttentionInput[] }, key: string): AttentionInput {
  const item = result.raise.find((candidate) => candidate.key === key);
  if (!item) throw new Error(`${key} was not raised`);
  return item;
}
const raisedKeys = (result: { raise: AttentionInput[] }) => result.raise.map((item) => item.key);

function everythingFailing(): Overrides {
  return {
    backups: [instance({ ageHours: 8 * 24, expiresInHours: 1 })],
    lastPrune: {
      at: hoursAgo(1),
      ok: false,
      problems: Array.from({ length: 64 }, (_, index) => `scheduled-${"x".repeat(100)}-${index}`),
    },
    scheduledRuns: [failed(hoursAgo(1), "0193a1b2-0000-7000-8000-000000000001"), failed()],
    operationRuns: {
      create: { failed: true, at: hoursAgo(1), jobId: "0193a1b2-0000-7000-8000-000000000002" },
      restore: { failed: true, at: hoursAgo(1) },
      delete: { failed: true, at: hoursAgo(1) },
      prune: { failed: true, at: hoursAgo(1) },
    },
    offHost: {
      targetId: TARGET,
      recipients: [],
      copyRuns: [{ status: "failed", error: "Access denied", finishedAt: hoursAgo(1) }],
      targetRun: null,
    },
  };
}

const TARGET = "backup-target-s3";
const COPY_FAILED = `backup-copy-failed:${TARGET}`;
const R1 = `age1${"q".repeat(58)}`;
type CopyRun = NonNullable<BackupAttentionInput["copyRuns"]>[number];
const copyRun = (status: CopyRun["status"], hours: number, error: string | null = null) => ({
  status,
  error,
  finishedAt: hoursAgo(hours),
});
const offHost = (
  values: Partial<NonNullable<Overrides["offHost"]>> = {},
): NonNullable<Overrides["offHost"]> => ({
  targetId: TARGET,
  recipients: [R1],
  copyRuns: [],
  targetRun: null,
  knownTargetIds: [],
  ...values,
});

describe("off-host items", () => {
  it("raises a copy failure when the newest copy failed and resolves it when a later one succeeds", () => {
    const failing = evaluate({ offHost: offHost({ copyRuns: [copyRun("failed", 1, "Denied")] }) });
    expect(raised(failing, COPY_FAILED)).toMatchObject({
      severity: "warning",
      clearance: "condition",
      title: "Copying backups off-host failed",
    });
    expect(raised(failing, COPY_FAILED).detail).not.toContain("Denied");
    const fixed = evaluate({
      offHost: offHost({ copyRuns: [copyRun("succeeded", 1), copyRun("failed", 2)] }),
    });
    expect(fixed.resolve).toContain(COPY_FAILED);
  });

  it("raises for a retention run that failed after the newest successful copy", () => {
    const retentionFailedLater = evaluate({
      offHost: offHost({
        copyRuns: [copyRun("succeeded", 3)],
        targetRun: { finishedAt: hoursAgo(1), ok: false, lastFailedAt: hoursAgo(1) },
      }),
    });
    expect(raisedKeys(retentionFailedLater)).toContain(COPY_FAILED);
    const onlyRetention = evaluate({
      offHost: offHost({
        targetRun: { finishedAt: hoursAgo(1), ok: false, lastFailedAt: hoursAgo(1) },
      }),
    });
    expect(raisedKeys(onlyRetention)).toContain(COPY_FAILED);
  });

  it("keeps the failure raised after a successful retention run while check() refuses copies", () => {
    const result = evaluate({
      offHost: offHost({
        copyRuns: [copyRun("failed", 3, "Add the expiry rule shown on the target page")],
        targetRun: { finishedAt: hoursAgo(1), ok: true, lastFailedAt: null },
      }),
    });
    expect(raisedKeys(result)).toContain(COPY_FAILED);
    expect(result.resolve).not.toContain(COPY_FAILED);
  });

  it("keeps a failed retention run raised after a later successful one until a copy succeeds", () => {
    const retentionRecovered = evaluate({
      offHost: offHost({
        copyRuns: [copyRun("succeeded", 5)],
        targetRun: { finishedAt: hoursAgo(1), ok: true, lastFailedAt: hoursAgo(3) },
      }),
    });
    expect(raisedKeys(retentionRecovered)).toContain(COPY_FAILED);
    const copied = evaluate({
      offHost: offHost({
        copyRuns: [copyRun("succeeded", 2)],
        targetRun: { finishedAt: hoursAgo(1), ok: true, lastFailedAt: hoursAgo(3) },
      }),
    });
    expect(copied.resolve).toContain(COPY_FAILED);
  });

  it("decides nothing about the copy failure from successful retention runs alone", () => {
    const result = evaluate({
      offHost: offHost({ targetRun: { finishedAt: hoursAgo(1), ok: true, lastFailedAt: null } }),
    });
    expect(raisedKeys(result)).not.toContain(COPY_FAILED);
    expect(result.resolve).not.toContain(COPY_FAILED);
  });

  it.each(["interrupted by restart", "interrupted by update", "interrupted by handoff"])(
    "raises no copy failure for a copy that ended %s",
    (error) => {
      const result = evaluate({
        offHost: offHost({ copyRuns: [copyRun("failed", 1, error), copyRun("succeeded", 2)] }),
      });
      expect(raisedKeys(result)).not.toContain(COPY_FAILED);
      expect(result.resolve).toContain(COPY_FAILED);
      const alone = evaluate({ offHost: offHost({ copyRuns: [copyRun("failed", 1, error)] }) });
      expect(raisedKeys(alone)).not.toContain(COPY_FAILED);
      expect(alone.resolve).not.toContain(COPY_FAILED);
    },
  );

  it("resolves the copy failure of a target that is no longer enabled", () => {
    const result = evaluate({
      offHost: offHost({ targetId: null, knownTargetIds: [TARGET, "backup-target-old"] }),
    });
    expect(result.resolve).toEqual(
      expect.arrayContaining([COPY_FAILED, "backup-copy-failed:backup-target-old"]),
    );
  });

  it("raises the unencrypted warning while a target runs without recipients", () => {
    const result = evaluate({ offHost: offHost({ recipients: [] }) });
    expect(raised(result, "backup-offhost-unencrypted")).toMatchObject({
      severity: "warning",
      clearance: "condition",
      title: "Off-host copies are not encrypted",
      detail:
        "These copies contain the instance's secrets key and its sign-in secret. Anyone who can read them can decrypt stored credentials and impersonate users of this instance.",
    });
    expect(evaluate({ offHost: offHost() }).resolve).toContain("backup-offhost-unencrypted");
    expect(evaluate({ offHost: offHost({ targetId: null, recipients: [] }) }).resolve).toContain(
      "backup-offhost-unencrypted",
    );
    const unknown = evaluate({ offHost: offHost({ recipients: null }) });
    expect(raisedKeys(unknown)).not.toContain("backup-offhost-unencrypted");
    expect(unknown.resolve).not.toContain("backup-offhost-unencrypted");
  });

  it("decides nothing off-host without the off-host input", () => {
    const result = evaluate();
    expect([...raisedKeys(result), ...result.resolve].filter((key) => key.includes("off"))).toEqual(
      [],
    );
  });
});

const VERIFY_FAILED = "backup-verify-failed";
const DAY = 24 * HOUR;
/** Wednesday noon UTC of an ISO week of 2026, such as `2026-W49`. */
const inWeek = (week: string) =>
  new Date(Date.parse("2025-12-29T12:00:00.000Z") + ((Number(week.slice(6)) - 1) * 7 + 2) * DAY);
type RestoreTest = NonNullable<BackupAttentionInput["restoreTests"]>[number];
const restoreTest = (
  at: string,
  outcome: "passed" | "failed" | "skipped",
  backup = "scheduled-a",
): RestoreTest => ({
  at,
  backup,
  ok: outcome === "passed",
  durationMs: 60_000,
  skipped: outcome === "skipped" ? "disk" : null,
  message: outcome === "failed" ? "pg_restore exited with code 1" : null,
});
const verifyRun = (
  finishedAt: string,
  error: string | null = "The operations agent is busy",
  name = "scheduled-a",
) => ({ status: "failed" as const, error, finishedAt, name });

describe("restore test item", () => {
  it("raises verify-failed with the test time", () => {
    const T = hoursAgo(5);
    const result = evaluate({
      verify: {
        restoreTests: [
          restoreTest(T, "failed", "scheduled-b"),
          restoreTest(hoursAgo(9 * 24), "passed"),
        ],
      },
    });
    const item = raised(result, VERIFY_FAILED);
    expect(item).toMatchObject({
      clearance: "acknowledge",
      code: VERIFY_FAILED,
      params: { reason: "failed" },
      occurrenceRef: T,
      severity: "critical",
      source: BACKUP_ATTENTION_SOURCE,
      action: BACKUPS_ACTION,
    });
    expect(item.detail).toContain("scheduled-b");
    // The agent's message is error text and stays out of the item.
    expect(item.detail).not.toContain("pg_restore");
    expect(() => attentionInputSchema.parse(item)).not.toThrow();
  });

  it("raises verify-failed for two completed weeks without a pass, naming the later week", () => {
    const result = evaluate({
      now: inWeek("2026-W50"),
      verify: {
        restoreTests: [],
        monitoredSince: inWeek("2026-W46").toISOString(),
        verifyWeekly: true,
      },
    });
    expect(raised(result, VERIFY_FAILED).occurrenceRef).toBe("2026-W49");
    expect(raised(result, VERIFY_FAILED).detail).toContain("2026-W48 and 2026-W49");
  });

  it("counts a skipped test as not passed", () => {
    const now = inWeek("2026-W50");
    const result = evaluate({
      now,
      verify: {
        restoreTests: [
          restoreTest(new Date(now.getTime() - 7 * DAY).toISOString(), "skipped"),
          restoreTest(new Date(now.getTime() - 14 * DAY).toISOString(), "skipped"),
        ],
        monitoredSince: inWeek("2026-W40").toISOString(),
        verifyWeekly: true,
      },
    });
    expect(raised(result, VERIFY_FAILED)).toMatchObject({ occurrenceRef: "2026-W49" });
    expect(raised(result, VERIFY_FAILED).detail).toContain("skipped for lack of free space");
  });

  it("raises nothing in a new instance's first weeks or with verifyWeekly off", () => {
    for (const [oldest, now, verifyWeekly] of [
      ["2026-W48", "2026-W49", true],
      ["2026-W48", "2026-W50", true],
      ["2026-W40", "2026-W50", false],
    ] as const) {
      const result = evaluate({
        now: inWeek(now),
        verify: {
          restoreTests: [],
          monitoredSince: inWeek(oldest).toISOString(),
          verifyWeekly,
        },
      });
      expect(raisedKeys(result)).not.toContain(VERIFY_FAILED);
      expect(result.resolve).not.toContain(VERIFY_FAILED);
    }
  });

  it("raises nothing when one of the two completed weeks or the current one has a pass", () => {
    const now = inWeek("2026-W50");
    for (const passedAt of [
      inWeek("2026-W48"),
      inWeek("2026-W49"),
      new Date(now.getTime() - HOUR),
    ]) {
      const result = evaluate({
        now,
        verify: {
          restoreTests: [restoreTest(passedAt.toISOString(), "passed")],
          monitoredSince: inWeek("2026-W40").toISOString(),
          verifyWeekly: true,
        },
      });
      expect(raisedKeys(result)).not.toContain(VERIFY_FAILED);
    }
  });

  it("raises verify-failed with the ISO week when two jobs failed this week, not counting interrupted ones", () => {
    const now = inWeek("2026-W50");
    const at = (hours: number) => new Date(now.getTime() - hours * HOUR).toISOString();
    const twice = evaluate({
      now,
      verify: {
        restoreTests: [],
        verifyRuns: [verifyRun(at(2), "busy", "scheduled-c"), verifyRun(at(5))],
      },
    });
    expect(raised(twice, VERIFY_FAILED)).toMatchObject({
      occurrenceRef: "2026-W50",
      clearance: "acknowledge",
      severity: "critical",
    });
    expect(raised(twice, VERIFY_FAILED).detail).toContain("scheduled-c");
    for (const error of ["interrupted by restart", "interrupted by update"]) {
      const interrupted = evaluate({
        now,
        verify: { restoreTests: [], verifyRuns: [verifyRun(at(2), error), verifyRun(at(5))] },
      });
      expect(raisedKeys(interrupted)).not.toContain(VERIFY_FAILED);
    }
    // One failure last week and one this week are not two in this week.
    const acrossWeeks = evaluate({
      now,
      verify: {
        restoreTests: [],
        verifyRuns: [verifyRun(at(2)), verifyRun(new Date(now.getTime() - 7 * DAY).toISOString())],
      },
    });
    expect(raisedKeys(acrossWeeks)).not.toContain(VERIFY_FAILED);
  });

  it("resolves once the newest test passed, also after two failed jobs before it", () => {
    const now = inWeek("2026-W50");
    const at = (hours: number) => new Date(now.getTime() - hours * HOUR).toISOString();
    const result = evaluate({
      now,
      verify: {
        restoreTests: [restoreTest(at(1), "passed"), restoreTest(at(30), "failed")],
        verifyRuns: [verifyRun(at(3)), verifyRun(at(4))],
        monitoredSince: inWeek("2026-W40").toISOString(),
        verifyWeekly: true,
      },
    });
    expect(raisedKeys(result)).not.toContain(VERIFY_FAILED);
    expect(result.resolve).toContain(VERIFY_FAILED);
    const skippedNewest = evaluate({
      now,
      verify: { restoreTests: [restoreTest(at(1), "skipped"), restoreTest(at(30), "passed")] },
    });
    expect(skippedNewest.resolve).not.toContain(VERIFY_FAILED);
  });

  it("raises two failed jobs this week over an older failed test that was acknowledged", () => {
    const now = inWeek("2026-W50");
    const at = (hours: number) => new Date(now.getTime() - hours * HOUR).toISOString();
    const result = evaluate({
      now,
      verify: {
        restoreTests: [restoreTest(inWeek("2026-W47").toISOString(), "failed")],
        verifyRuns: [verifyRun(at(2)), verifyRun(at(5))],
        monitoredSince: inWeek("2026-W40").toISOString(),
        verifyWeekly: true,
      },
    });
    expect(raised(result, VERIFY_FAILED)).toMatchObject({
      title: "Restore tests failed twice this week",
      occurrenceRef: "2026-W50",
    });
  });

  it("raises two weeks without a pass over an older failed test, naming the later week", () => {
    const failedAt = inWeek("2026-W46").toISOString();
    const result = evaluate({
      now: inWeek("2026-W50"),
      verify: {
        restoreTests: [restoreTest(failedAt, "failed", "scheduled-b")],
        verifyRuns: [],
        monitoredSince: inWeek("2026-W40").toISOString(),
        verifyWeekly: true,
      },
    });
    const item = raised(result, VERIFY_FAILED);
    expect(item).toMatchObject({
      title: "No restore test passed for two weeks",
      occurrenceRef: "2026-W49",
    });
    expect(item.detail).toContain(`scheduled-b, failed at ${failedAt}`);
    // A test that failed after the later week ended is the newest occurrence.
    const freshFailure = new Date(inWeek("2026-W50").getTime() - HOUR).toISOString();
    const fresh = evaluate({
      now: inWeek("2026-W50"),
      verify: {
        restoreTests: [restoreTest(freshFailure, "failed")],
        verifyRuns: [],
        monitoredSince: inWeek("2026-W40").toISOString(),
        verifyWeekly: true,
      },
    });
    expect(raised(fresh, VERIFY_FAILED).occurrenceRef).toBe(freshFailure);
  });

  it("names the recorded cause of a failed test and only a neutral sentence without one", () => {
    const T = hoursAgo(5);
    const withReason = evaluate({
      verify: { restoreTests: [{ ...restoreTest(T, "failed"), reason: "image_missing" }] },
    });
    expect(raised(withReason, VERIFY_FAILED).detail).toBe(
      `The restore test of scheduled-a that started at ${T} failed: the PostgreSQL image the test needs is not on this host.`,
    );
    for (const reason of [undefined, "other"] as const) {
      const neutral = evaluate({
        verify: {
          restoreTests: [{ ...restoreTest(T, "failed"), ...(reason ? { reason } : {}) }],
        },
      });
      expect(raised(neutral, VERIFY_FAILED).detail).toBe(
        `The restore test of scheduled-a that started at ${T} failed.`,
      );
    }
  });

  it("decides nothing about restore tests from an agent that reports none", () => {
    const result = evaluate({
      verify: { verifyWeekly: true, monitoredSince: hoursAgo(90 * 24) },
    });
    expect([...raisedKeys(result), ...result.resolve]).not.toContain(VERIFY_FAILED);
  });
});

describe("evaluateBackupAttention", () => {
  it("raises a scheduled failure as warning, then critical after two slots, and resolves on success", () => {
    expect(
      raised(evaluate({ scheduledRuns: [failed()] }), "backup-failed:scheduled").severity,
    ).toBe("warning");
    expect(
      raised(evaluate({ scheduledRuns: [failed(), failed()] }), "backup-failed:scheduled").severity,
    ).toBe("critical");
    expect(evaluate({ scheduledRuns: [succeeded(), failed()] }).resolve).toContain(
      "backup-failed:scheduled",
    );
  });

  it("counts a parked scheduled run as failed", () => {
    expect(
      raised(
        evaluate({
          scheduledRuns: [{ status: "running", recoveryRequired: true, finishedAt: null }],
        }),
        "backup-failed:scheduled",
      ),
    ).toBeDefined();
  });

  it("names the failed scheduled job", () => {
    expect(
      raised(
        evaluate({ scheduledRuns: [failed(hoursAgo(1), "0193a1b2-0000-7000-8000-00000000000a")] }),
        "backup-failed:scheduled",
      ).detail,
    ).toContain("0193a1b2-0000-7000-8000-00000000000a");
  });

  it("gives no reading of the scheduled runs before the first one ends", () => {
    const result = evaluate({ scheduledRuns: [] });
    expect(raisedKeys(result)).not.toContain("backup-failed:scheduled");
    expect(result.resolve).not.toContain("backup-failed:scheduled");
  });

  it.each(["create", "restore", "delete", "prune"] as const)(
    "raises a failed %s and resolves it once its newest run succeeded",
    (operation) => {
      const key = `backup-operation-failed:${operation}`;
      const failing = raised(
        evaluate({ operationRuns: { [operation]: { failed: true, at: hoursAgo(1) } } }),
        key,
      );
      expect(failing).toMatchObject({ severity: "warning", title: `A backup ${operation} failed` });
      expect(
        evaluate({ operationRuns: { [operation]: { failed: false, at: hoursAgo(1) } } }).resolve,
      ).toContain(key);
      const unknown = evaluate();
      expect(raisedKeys(unknown)).not.toContain(key);
      expect(unknown.resolve).not.toContain(key);
    },
  );

  it("raises stale after 48 hours and critical after 7 days, only with the schedule on", () => {
    expect(raised(evaluate({ newestInstanceAgeHours: 49 }), "backup-stale").severity).toBe(
      "warning",
    );
    expect(raised(evaluate({ newestInstanceAgeHours: 49 }), "backup-stale").title).toBe(
      "No backup for 2 days",
    );
    expect(raised(evaluate({ newestInstanceAgeHours: 7 * 24 + 1 }), "backup-stale").severity).toBe(
      "critical",
    );
    expect(
      raisedKeys(evaluate({ newestInstanceAgeHours: 200, scheduleEnabled: false })),
    ).not.toContain("backup-stale");
    expect(evaluate({ newestInstanceAgeHours: 47 }).resolve).toContain("backup-stale");
  });

  it("raises stale without any backup once the oldest scheduled run is older than 48 hours", () => {
    expect(
      raised(
        evaluate({ backups: [], scheduledRuns: [failed(hoursAgo(1)), failed(hoursAgo(50))] }),
        "backup-stale",
      ),
    ).toBeDefined();
    const young = evaluate({ backups: [], scheduledRuns: [failed(hoursAgo(1))] });
    expect(raisedKeys(young)).not.toContain("backup-stale");
    expect(young.resolve).not.toContain("backup-stale");
  });

  it("counts a parked run from its creation when no backup exists", () => {
    const parked: ScheduledRun = {
      status: "running",
      recoveryRequired: true,
      createdAt: hoursAgo(60),
      finishedAt: null,
    };
    expect(raised(evaluate({ backups: [], scheduledRuns: [parked] }), "backup-stale").title).toBe(
      "No backup for 2 days",
    );
    expect(
      raisedKeys(
        evaluate({ backups: [], scheduledRuns: [{ ...parked, createdAt: hoursAgo(10) }] }),
      ),
    ).not.toContain("backup-stale");
  });

  it("falls back to the given start time when no scheduled run exists", () => {
    const fallback = (since: string | null) =>
      evaluateBackupAttention({
        now: NOW,
        scheduleEnabled: true,
        inventory: { backups: [], lastPrune: null, retentionDays: 30 },
        scheduledRuns: [],
        staleFallbackSince: since,
        operationRuns: { create: null, restore: null, delete: null, prune: null },
      });
    expect(raised(fallback(hoursAgo(8 * 24)), "backup-stale").severity).toBe("critical");
    expect(raisedKeys(fallback(hoursAgo(12)))).not.toContain("backup-stale");
    expect(raisedKeys(fallback(null))).not.toContain("backup-stale");
  });

  it("prefers the scheduled runs over the fallback start time", () => {
    const result = evaluateBackupAttention({
      now: NOW,
      scheduleEnabled: true,
      inventory: { backups: [], lastPrune: null, retentionDays: 30 },
      scheduledRuns: [failed(hoursAgo(1))],
      staleFallbackSince: hoursAgo(30 * 24),
      operationRuns: { create: null, restore: null, delete: null, prune: null },
    });
    expect(raisedKeys(result)).not.toContain("backup-stale");
  });

  it("warns when the newest backup expires soon and nothing newer was created", () => {
    const item = raised(
      evaluate({ retentionDays: 30, newestInstanceAgeHours: 40, newestInstanceExpiresInHours: 71 }),
      "backup-expiring",
    );
    expect(item.severity).toBe("critical");
    expect(item.title).toBe(
      `The newest backup expires on ${hoursAhead(71).slice(0, 10)} and nothing newer exists`,
    );
    expect(
      evaluate({ retentionDays: 30, newestInstanceAgeHours: 40, newestInstanceExpiresInHours: 73 })
        .resolve,
    ).toContain("backup-expiring");
  });

  it("stays quiet under short retention while the schedule keeps producing backups", () => {
    expect(
      raisedKeys(
        evaluate({ retentionDays: 2, newestInstanceAgeHours: 3, newestInstanceExpiresInHours: 45 }),
      ),
    ).not.toContain("backup-expiring");
    expect(
      raised(
        evaluate({
          retentionDays: 2,
          newestInstanceAgeHours: 37,
          newestInstanceExpiresInHours: 11,
        }),
        "backup-expiring",
      ),
    ).toBeDefined();
  });

  it("keeps the last good timestamp and stale warning after a failed integrity check", () => {
    const good = instance({ ageHours: 96 });
    const damaged = {
      ...instance({ ageHours: 1 }),
      checks: { integrity: { at: hoursAgo(0), ok: false }, restoreTest: null },
    };
    const backups = [damaged, good];
    expect(newestRestorableInstance(backups)?.createdAt).toBe(hoursAgo(96));
    expect(
      readBackupStaleness({
        now: NOW,
        scheduleEnabled: true,
        scheduledRuns: [],
        inventory: { backups },
      }),
    ).toEqual({
      stale: true,
      severity: "warning",
      since: hoursAgo(96),
      newestBackupId: good.backupId,
    });
  });

  it("ignores corrupt and unrestorable entries when judging stale and expiring", () => {
    expect(
      raised(
        evaluate({ backups: [unrestorable({ ageHours: 1 }), instance({ ageHours: 49 })] }),
        "backup-stale",
      ),
    ).toBeDefined();
    expect(
      raised(
        evaluate({
          backups: [
            { ...instance({ ageHours: 1 }), foreign: true },
            corrupt({ ageHours: 1 }),
            services({ ageHours: 1 }),
            instance({ ageHours: 49 }),
          ],
        }),
        "backup-stale",
      ),
    ).toBeDefined();
  });

  it("raises a failed or overdue prune with its problems and ignores an unknown one", () => {
    expect(
      raised(
        evaluate({ lastPrune: { at: hoursAgo(1), ok: false, problems: ["old1"] } }),
        "backup-prune-failed",
      ).detail,
    ).toContain("old1");
    expect(
      raised(evaluate({ lastPrune: { at: hoursAgo(49), ok: true } }), "backup-prune-failed"),
    ).toBeDefined();
    expect(raisedKeys(evaluate({ lastPrune: null }))).not.toContain("backup-prune-failed");
    expect(evaluate({ lastPrune: null }).resolve).not.toContain("backup-prune-failed");
    expect(evaluate({ lastPrune: { at: hoursAgo(1), ok: true } }).resolve).toContain(
      "backup-prune-failed",
    );
  });

  it("uses keys the attention pattern accepts and inputs raiseAttention accepts", () => {
    const result = evaluate(everythingFailing());
    expect(raisedKeys(result).sort()).toEqual([
      "backup-copy-failed:backup-target-s3",
      "backup-expiring",
      "backup-failed:scheduled",
      "backup-offhost-unencrypted",
      "backup-operation-failed:create",
      "backup-operation-failed:delete",
      "backup-operation-failed:prune",
      "backup-operation-failed:restore",
      "backup-prune-failed",
      "backup-stale",
    ]);
    for (const item of result.raise) {
      expect(item.key).toMatch(ATTENTION_KEY_PATTERN);
      expect(item.code).toBe(item.key.split(":")[0]);
      expect(item.params).toEqual(expect.any(Object));
      expect(() => attentionInputSchema.parse(item)).not.toThrow();
      expect(item).toMatchObject({
        source: BACKUP_ATTENTION_SOURCE,
        action: BACKUPS_ACTION,
        clearance: "condition",
      });
    }
    expect(raised(result, "backup-operation-failed:create").detail).toContain(
      "0193a1b2-0000-7000-8000-000000000002",
    );
  });

  it("never raises and resolves the same key in one evaluation", () => {
    for (const overrides of [everythingFailing(), {}]) {
      const result = evaluate(overrides);
      for (const key of raisedKeys(result)) expect(result.resolve).not.toContain(key);
    }
  });
});
