import { ATTENTION_KEY_PATTERN, attentionInputSchema } from "@openmapx/core/api-contracts";
import type { EngineHold, ReleaseOutcome, ReleaseRootHold } from "@openmapx/core/ops";
import { beforeEach, describe, expect, it, vi } from "vitest";

const stored = vi.hoisted(() => ({ keys: [] as string[] }));
const raiseAttention = vi.hoisted(() => vi.fn(async (_entry: { key: string }) => "inserted"));
const resolveAttention = vi.hoisted(() => vi.fn(async (_key: string): Promise<void> => {}));
const listAttentionKeys = vi.hoisted(() =>
  vi.fn(async (prefix: string) => stored.keys.filter((key) => key.startsWith(prefix))),
);
vi.mock("../attention", () => ({ raiseAttention, resolveAttention, listAttentionKeys }));

const { applyUpdateAttention, planUpdateAttention } = await import("../update-attention");
type Input = Parameters<typeof planUpdateAttention>[0];
type Plan = ReturnType<typeof planUpdateAttention>;
type Status = Exclude<Input["status"], { unavailable: true }>;

const now = new Date("2026-12-08T10:00:00.000Z");
const D = "a".repeat(64);
const D1 = "b".repeat(64);
const D2 = "c".repeat(64);
const U1 = "0b7f8a1e-2d4c-4b6a-9e3f-1a2b3c4d5e6f";
const U2 = "1c8f9b2f-3e5d-4c7b-8f4a-2b3c4d5e6f70";
const LEASE = "2d9fac30-4f6e-4d8c-9a5b-3c4d5e6f7081";
const digest = (c: string) => `sha256:${c.repeat(64)}`;
const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 3_600_000);
const daysAgo = (days: number) => hoursAgo(days * 24);
const closed: Status = { update: null, progress: null, open: false };

function input(
  fields: Partial<Omit<Input, "check" | "inspection">> & {
    check?: Partial<Input["check"]>;
    inspection?: Record<string, unknown> | null;
  } = {},
): Input {
  return {
    status: closed,
    now,
    ...fields,
    inspection: (fields.inspection ?? null) as Input["inspection"],
    check: {
      lastAttemptAt: daysAgo(1),
      lastSuccessAt: daysAgo(1),
      lastError: null,
      installedAt: daysAgo(100),
      lastReportedUpdateId: null,
      automaticCheck: true,
      ...fields.check,
    },
  };
}

function outcome(
  value: ReleaseOutcome | null,
  updateId: string,
  extra: Partial<Pick<Status, "open" | "hardlinks" | "revertRequired">> & {
    updatedAt?: string;
    backupId?: string | null;
  } = {},
): Status {
  return {
    update: {
      version: 1,
      updateId,
      apiJobId: "job-1",
      maintenanceId: null,
      from: {
        releaseId: "release-1",
        manifestDigest: digest("1"),
        ociDigest: null,
        revisionId: `cfg1_${"A".repeat(43)}`,
        agentImageId: digest("2"),
      },
      to: {
        releaseId: "release-2",
        manifestDigest: digest("3"),
        ociDigest: null,
        imagePrefix: "ghcr.io/openmapx",
        helperImageId: digest("4"),
      },
      backupId: extra.backupId === undefined ? "pre-update-job-1" : extra.backupId,
      createdAt: daysAgo(1).toISOString(),
    },
    progress: {
      version: 1,
      updateId,
      attemptId: U2,
      outcome: value,
      phase: "replacing",
      fingerprintBefore: null,
      committedRevisionId: null,
      failedService: "web",
      message: "web did not become healthy",
      services: [],
      updatedAt: extra.updatedAt ?? daysAgo(1).toISOString(),
    },
    open: extra.open ?? (value === "partial" || value === "unknown"),
    ...(extra.hardlinks !== undefined ? { hardlinks: extra.hardlinks } : {}),
    ...(extra.revertRequired ? { revertRequired: true } : {}),
  };
}
const withHardlinks = (hardlinks: "unchanged" | "applied" | "failed" | null): Status =>
  outcome("committed", U1, { hardlinks });
const withHolds = (engineHolds: EngineHold[]): Status => ({ ...closed, engineHolds });
const withRoots = (heldRoots: ReleaseRootHold[]): Status => ({ ...closed, heldRoots });
const hold: EngineHold = {
  serviceId: "postgis",
  imageMajor: 19,
  foundMajors: [18],
  heldImage: `ghcr.io/baosystems/postgis:18-3.6@sha256:${"d".repeat(64)}`,
};
const keys = (plan: Plan) => plan.raise.map((entry) => entry.key);
const available = (hex: string) => ({
  key: `platform-update-available:${hex}`,
  severity: "info" as const,
  source: "updates",
  title: "OpenMapX 1.1.0 is available",
});

/** Inputs that together raise every item the plan knows. */
function everyPlan(): Plan[] {
  return [
    planUpdateAttention(
      input({
        inspection: { relation: "newer", availableDigest: D, availableVersion: "1.1.0" },
        check: { lastSuccessAt: daysAgo(8), lastError: "registry unreachable (runtime)" },
      }),
    ),
    planUpdateAttention(input({ status: outcome("contained", U1) })),
    planUpdateAttention(input({ status: outcome("rolled_back", U1) })),
    planUpdateAttention(input({ status: outcome("partial", U1) })),
    planUpdateAttention(input({ status: outcome("unknown", U1) })),
    planUpdateAttention(input({ status: outcome("partial", U1, { revertRequired: true }) })),
    planUpdateAttention(input({ status: { ...outcome("committed", U1), hostAttempt: "stopped" } })),
    planUpdateAttention(input({ status: withHolds([hold]) })),
    planUpdateAttention(
      input({
        status: withRoots([
          { leaseId: LEASE, reason: "attempts_unreadable", since: now.toISOString() },
        ]),
      }),
    ),
    planUpdateAttention(input({ status: { unavailable: true, unreadable: true } })),
  ];
}
const allRaised = () => everyPlan().flatMap((plan) => plan.raise);
const allKeys = () => [
  ...allRaised().map((entry) => entry.key),
  ...everyPlan().flatMap((plan) => [...plan.resolve, ...plan.resolvePrefix]),
];

beforeEach(() => {
  stored.keys = [];
  vi.clearAllMocks();
});

describe("planUpdateAttention", () => {
  it("raises available with the digest key and resolves other candidates", () => {
    const plan = planUpdateAttention(
      input({
        inspection: {
          relation: "newer",
          availableDigest: D,
          availableVersion: "1.1.0",
          availableImpacts: ["security"],
        },
      }),
    );
    expect(plan.raise).toContainEqual(
      expect.objectContaining({
        key: `platform-update-available:${D}`,
        severity: "warning",
        clearance: "condition",
        title: "OpenMapX 1.1.0 is available",
        detail:
          "It includes security fixes. Open Updates to read its release notes. To apply it, run `openmapx update check` on the host, then the `openmapx update apply` command it prints.",
        action: { label: "Open Updates", href: "/admin/system/updates" },
      }),
    );
    expect(plan.resolvePrefix).toContain("platform-update-available:");
  });

  it("raises an available rebuild as information without security impacts", () => {
    const plan = planUpdateAttention(
      input({ inspection: { relation: "rebuild", availableDigest: D, availableReleaseId: "r-9" } }),
    );
    expect(plan.raise).toContainEqual(
      expect.objectContaining({ severity: "info", title: "OpenMapX r-9 is available" }),
    );
  });

  it("resolves every available item when the check finds no newer candidate, as after a switch to a slower channel", () => {
    const plan = planUpdateAttention(input({ inspection: { relation: "older" } }));
    expect(plan.raise).toEqual([]);
    expect(plan.resolvePrefix).toContain("platform-update-available:");
  });

  it("leaves available items alone when this run did not check", () => {
    expect(planUpdateAttention(input()).resolvePrefix).not.toContain("platform-update-available:");
  });

  it("raises a rolled-back item once per update id, and a second failed update after the first was acknowledged", () => {
    const first = planUpdateAttention(
      input({ status: outcome("rolled_back", U1), check: { lastReportedUpdateId: null } }),
    );
    expect(first.raise).toContainEqual(
      expect.objectContaining({
        key: "platform-update-rolled-back",
        clearance: "acknowledge",
        occurrenceRef: U1,
        title: "The update to release-2 was rolled back",
        detail: "The update failed at web; release-1 was restored automatically.",
      }),
    );
    expect(first.reportedUpdateId).toBe(U1);
    const again = planUpdateAttention(
      input({ status: outcome("rolled_back", U1), check: { lastReportedUpdateId: U1 } }),
    );
    expect(again.raise).toEqual([]);
    expect(again.reportedUpdateId).toBe(U1);
    const second = planUpdateAttention(
      input({ status: outcome("contained", U2), check: { lastReportedUpdateId: U1 } }),
    );
    expect(second.raise).toContainEqual(
      expect.objectContaining({
        key: "platform-update-failed",
        occurrenceRef: U2,
        title: "The update to release-2 did not change anything",
      }),
    );
    expect(second.reportedUpdateId).toBe(U2);
  });

  it.each([null, "unknown", "partial", "committed"] as const)(
    "never raises a false interruption during a live host attempt with %s progress",
    (value) => {
      const plan = planUpdateAttention(
        input({
          status: {
            ...outcome(value, U1, { open: value !== "committed" }),
            hostAttempt: "running",
          },
        }),
      );
      expect(keys(plan)).not.toContain("platform-update-partial");
      expect(keys(plan)).not.toContain("platform-update-recovery");
      expect(keys(plan)).not.toContain("platform-update-host-held");
      expect(plan.resolve).toContain("platform-update-recovery");
      expect(plan.resolve).toContain("platform-update-partial");
    },
  );
  it.each(["partial", "unknown", null] as const)(
    "preserves open update alerts when the launcher cannot be verified (%s)",
    (value) => {
      const plan = planUpdateAttention(
        input({ status: { ...outcome(value, U1, { open: true }), hostAttempt: "unverified" } }),
      );
      expect(keys(plan)).not.toContain("platform-update-host-held");
      for (const key of ["platform-update-partial", "platform-update-recovery"]) {
        expect(keys(plan)).not.toContain(key);
        expect(plan.resolve).not.toContain(key);
      }
    },
  );
  it("keeps a closed host attempt visible until its lease is released", () => {
    const committed = outcome("committed", U1);
    const held = planUpdateAttention(input({ status: { ...committed, hostAttempt: "stopped" } }));
    expect(held.raise).toContainEqual(
      expect.objectContaining({
        key: "platform-update-host-held",
        severity: "critical",
        detail: expect.stringContaining("openmapx update finish"),
      }),
    );
    const uncertain = planUpdateAttention(
      input({ status: { ...committed, hostAttempt: "unverified" } }),
    );
    expect(uncertain.raise).toContainEqual(
      expect.objectContaining({
        key: "platform-update-host-held",
        detail: expect.stringContaining("openmapx update status"),
      }),
    );
    expect(uncertain.raise[0]?.detail).not.toContain("update finish");
    expect(planUpdateAttention(input({ status: committed })).resolve).toContain(
      "platform-update-host-held",
    );
  });

  it("raises partial and recovery as critical conditions and resolves them on committed or reverted", () => {
    const partial = planUpdateAttention(input({ status: outcome("partial", U1, { open: true }) }));
    expect(partial.raise).toContainEqual(
      expect.objectContaining({
        key: "platform-update-partial",
        severity: "critical",
        clearance: "condition",
        title: "The update to release-2 stopped after the database migration",
        detail:
          "The update stopped after the database migration. Run `openmapx update finish` on the host to finish it, or `openmapx update revert` to return to release-1 with the backup pre-update-job-1.",
      }),
    );
    expect(keys(partial)).not.toContain("platform-update-recovery");
    expect(partial.reportedUpdateId).toBeNull();
    const unknown = planUpdateAttention(input({ status: outcome("unknown", U1) }));
    expect(unknown.raise).toContainEqual(
      expect.objectContaining({
        key: "platform-update-recovery",
        severity: "critical",
        title: "The outcome of the update to release-2 is unknown",
        detail: "The update's outcome is unknown. Run `openmapx update status` on the host.",
        params: { to: "release-2" },
      }),
    );
    const reverted = planUpdateAttention(
      input({ status: outcome("reverted", U1, { open: false }) }),
    );
    expect(reverted.resolve).toEqual(
      expect.arrayContaining(["platform-update-partial", "platform-update-recovery"]),
    );
    const committed = planUpdateAttention(
      input({ status: outcome("committed", U1, { hardlinks: "applied" }) }),
    );
    expect(committed.resolve).toEqual(
      expect.arrayContaining([
        "platform-update-partial",
        "platform-update-failed",
        "platform-update-rolled-back",
        "platform-update-recovery",
      ]),
    );
  });

  it("resolves every available item once when an update is first reported committed", () => {
    const first = planUpdateAttention(input({ status: withHardlinks("applied") }));
    expect(first.resolvePrefix).toContain("platform-update-available:");
    expect(first.reportedUpdateId).toBe(U1);
    const later = planUpdateAttention(
      input({ status: withHardlinks("applied"), check: { lastReportedUpdateId: U1 } }),
    );
    expect(later.resolvePrefix).not.toContain("platform-update-available:");
  });

  it("raises recovery for an open update without an outcome while no helper runs", () => {
    expect(
      keys(planUpdateAttention(input({ status: outcome(null, U1, { open: true }) }))),
    ).toContain("platform-update-recovery");
    expect(
      planUpdateAttention(input({ status: outcome(null, U1, { open: false }) })).resolve,
    ).toContain("platform-update-recovery");
  });

  it("names only finish for a partial update without a backup, and only revert once a revert began", () => {
    const noBackup = planUpdateAttention(
      input({ status: outcome("partial", U1, { backupId: null }) }),
    );
    expect(noBackup.raise).toContainEqual(
      expect.objectContaining({
        key: "platform-update-partial",
        detail:
          "The update stopped after the database migration. Run `openmapx update finish` on the host to finish it.",
      }),
    );
    const reverting = planUpdateAttention(
      input({ status: outcome("partial", U1, { revertRequired: true }) }),
    );
    expect(reverting.raise).toContainEqual(
      expect.objectContaining({
        key: "platform-update-partial",
        detail:
          "The update stopped after the database migration and its revert was interrupted. Run `openmapx update revert` on the host to continue it.",
      }),
    );
  });

  it("raises no data-link or converge item, which no host command clears", () => {
    for (const hardlinks of ["failed", null] as const) {
      const plan = planUpdateAttention(input({ status: withHardlinks(hardlinks) }));
      expect(plan.raise).toEqual([]);
    }
    const removed = [
      "platform-update-links-owed",
      "platform-converge-failed",
      "platform-converge-incomplete",
    ];
    for (const key of allKeys()) expect(removed).not.toContain(key);
  });

  it("raises check-failing after seven days without success", () => {
    const plan = planUpdateAttention(
      input({ check: { lastSuccessAt: daysAgo(8), lastError: "registry unreachable (runtime)" } }),
    );
    expect(plan.raise).toContainEqual(
      expect.objectContaining({
        key: "platform-update-check-failing",
        severity: "info",
        title: "The update check has not succeeded for 7 days",
        detail: expect.stringContaining("registry unreachable (runtime)"),
      }),
    );
  });

  it("raises check-failing for a check that never succeeded, seven days after the instance was set up", () => {
    const never = { lastSuccessAt: null, lastAttemptAt: hoursAgo(2), lastError: "denied" };
    expect(
      keys(planUpdateAttention(input({ check: { ...never, installedAt: daysAgo(8) } }))),
    ).toContain("platform-update-check-failing");
    const fresh = planUpdateAttention(input({ check: { ...never, installedAt: daysAgo(2) } }));
    expect(keys(fresh)).not.toContain("platform-update-check-failing");
    expect(fresh.resolve).toContain("platform-update-check-failing");
    expect(
      keys(planUpdateAttention(input({ check: { ...never, installedAt: null } }))),
    ).not.toContain("platform-update-check-failing");
  });

  it("does not raise check-failing at once when the automatic check is switched back on", () => {
    const plan = planUpdateAttention(
      input({
        check: { lastSuccessAt: daysAgo(90), lastAttemptAt: daysAgo(60), lastError: "old" },
      }),
    );
    expect(keys(plan)).not.toContain("platform-update-check-failing");
    expect(plan.resolve).not.toContain("platform-update-check-failing");
  });

  it("raises check-failing only when the latest attempt failed", () => {
    const claim = { lastSuccessAt: daysAgo(8), lastError: null };
    const pending = planUpdateAttention(
      input({ check: { ...claim, lastAttemptAt: new Date(now.getTime() - 1000) } }),
    );
    expect(keys(pending)).not.toContain("platform-update-check-failing");
    expect(pending.resolve).not.toContain("platform-update-check-failing");
    const expired = planUpdateAttention(
      input({ check: { ...claim, lastAttemptAt: new Date(now.getTime() - 60_000) } }),
    );
    expect(expired.raise).toContainEqual(
      expect.objectContaining({
        key: "platform-update-check-failing",
        detail: expect.stringContaining("did not record a result"),
      }),
    );
    expect(
      keys(
        planUpdateAttention(
          input({ check: { lastSuccessAt: daysAgo(8), lastAttemptAt: null, lastError: "x" } }),
        ),
      ),
    ).not.toContain("platform-update-check-failing");
  });

  it("resolves check-failing after a success, and when the automatic check is off", () => {
    expect(planUpdateAttention(input()).resolve).toContain("platform-update-check-failing");
    const off = planUpdateAttention(
      input({ check: { lastSuccessAt: daysAgo(30), lastError: "x", automaticCheck: false } }),
    );
    expect(keys(off)).not.toContain("platform-update-check-failing");
    expect(off.resolve).toContain("platform-update-check-failing");
  });

  it("raises and resolves engine-data-format per held service", () => {
    const plan = planUpdateAttention(input({ status: withHolds([hold]) }));
    expect(plan.raise).toContainEqual(
      expect.objectContaining({
        key: "engine-data-format:postgis",
        severity: "warning",
        title: "postgis stays on PostgreSQL 18 because its data is from that version",
        detail: expect.stringContaining(hold.heldImage),
        action: { label: "Open Services", href: "/admin/system/services" },
      }),
    );
    expect(plan.resolvePrefix).toContain("engine-data-format:");
    expect(planUpdateAttention(input()).resolvePrefix).not.toContain("engine-data-format:");
    expect(planUpdateAttention(input({ status: withHolds([]) })).resolvePrefix).toContain(
      "engine-data-format:",
    );
  });

  it("raises an engine hold again when its found major changes", () => {
    const first = planUpdateAttention(input({ status: withHolds([hold]) })).raise[0];
    const changed = planUpdateAttention(
      input({ status: withHolds([{ ...hold, foundMajors: [17] }]) }),
    ).raise[0];
    expect(first?.occurrenceRef).toBeDefined();
    expect(changed?.occurrenceRef).not.toBe(first?.occurrenceRef);
  });

  it("raises an item per held finish or revert root, pointing at control status", () => {
    const plan = planUpdateAttention(
      input({
        status: withRoots([
          { leaseId: LEASE, reason: "maintenance_unreadable", since: now.toISOString() },
        ]),
      }),
    );
    expect(plan.raise).toContainEqual(
      expect.objectContaining({
        key: `platform-update-root-held:${LEASE}`,
        detail: expect.stringMatching(
          /maintenance record cannot be read.*`openmapx control status`/,
        ),
      }),
    );
    expect(plan.resolvePrefix).toContain("platform-update-root-held:");
  });

  it("changes nothing from the agent's state when release.status is unavailable", () => {
    expect(
      planUpdateAttention(
        input({
          status: { unavailable: true },
          check: { lastReportedUpdateId: null },
        }),
      ),
    ).toEqual({
      raise: [],
      resolve: ["platform-update-check-failing"],
      resolvePrefix: [],
      reportedUpdateId: null,
    });
  });

  it("raises check-failing while the agent cannot be reached", () => {
    const plan = planUpdateAttention(
      input({
        status: { unavailable: true },
        check: { lastSuccessAt: daysAgo(8), lastError: "the operations agent was unavailable" },
      }),
    );
    expect(keys(plan)).toEqual(["platform-update-check-failing"]);
  });

  it("raises the candidate this run found while release.status is unavailable", () => {
    const plan = planUpdateAttention(
      input({
        status: { unavailable: true },
        inspection: { relation: "newer", availableDigest: D, availableVersion: "1.1.0" },
      }),
    );
    expect(keys(plan)).toEqual([`platform-update-available:${D}`]);
    expect(plan.resolvePrefix).toEqual(["platform-update-available:"]);
  });

  it("raises an item when the agent cannot read the update's state, never reading it as no update", () => {
    const plan = planUpdateAttention(input({ status: { unavailable: true, unreadable: true } }));
    expect(plan).toMatchObject({ resolve: ["platform-update-check-failing"], resolvePrefix: [] });
    expect(plan.raise).toEqual([
      expect.objectContaining({
        key: "platform-update-unreadable",
        severity: "critical",
        detail:
          "The API cannot read the host update records. Until it can, service and configuration changes are refused. Run `openmapx update status` on the host.",
      }),
    ]);
    expect(planUpdateAttention(input()).resolve).toContain("platform-update-unreadable");
  });

  it("keeps the helper's message free of addresses", () => {
    const status = outcome("contained", U1);
    if (status.progress)
      status.progress.message = "pull failed: https://user:pw@registry.example/v2";
    const [raised] = planUpdateAttention(input({ status })).raise;
    expect(raised?.detail).not.toContain("registry.example");
  });

  it("matches the attention key grammar for every key", () => {
    for (const key of allKeys()) expect(key).toMatch(ATTENTION_KEY_PATTERN);
  });

  it("produces inputs the attention contract accepts", () => {
    const raised = allRaised();
    expect(raised.length).toBeGreaterThanOrEqual(10);
    for (const entry of raised) {
      expect(attentionInputSchema.safeParse(entry).success).toBe(true);
      expect(entry.source).toBe("updates");
      expect(entry.code).toBe(entry.key.split(":")[0]);
      expect(entry.params).toEqual(expect.any(Object));
    }
  });
});

describe("applyUpdateAttention", () => {
  it("resolves the available prefix without removing the candidate it raises", async () => {
    stored.keys = [`platform-update-available:${D1}`, `platform-update-available:${D2}`];
    await applyUpdateAttention({
      raise: [available(D2)],
      resolve: [],
      resolvePrefix: ["platform-update-available:"],
      reportedUpdateId: null,
    });
    expect(listAttentionKeys).toHaveBeenCalledWith("platform-update-available:");
    expect(resolveAttention).toHaveBeenCalledWith(`platform-update-available:${D1}`);
    expect(resolveAttention).not.toHaveBeenCalledWith(`platform-update-available:${D2}`);
    expect(raiseAttention).toHaveBeenCalledWith(
      expect.objectContaining({ key: `platform-update-available:${D2}` }),
    );
  });

  it("resolves, then resolves prefixes, then raises", async () => {
    const order: string[] = [];
    resolveAttention.mockImplementation(async (key: string) => {
      order.push(`resolve ${key}`);
    });
    listAttentionKeys.mockImplementationOnce(async (prefix: string) => {
      order.push(`list ${prefix}`);
      return ["engine-data-format:web"];
    });
    raiseAttention.mockImplementation(async (entry: { key: string }) => {
      order.push(`raise ${entry.key}`);
      return "inserted";
    });
    await applyUpdateAttention({
      raise: [available(D)],
      resolve: ["platform-update-partial"],
      resolvePrefix: ["engine-data-format:"],
      reportedUpdateId: null,
    });
    expect(order).toEqual([
      "resolve platform-update-partial",
      "list engine-data-format:",
      "resolve engine-data-format:web",
      `raise platform-update-available:${D}`,
    ]);
  });
});
