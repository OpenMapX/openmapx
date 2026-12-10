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
