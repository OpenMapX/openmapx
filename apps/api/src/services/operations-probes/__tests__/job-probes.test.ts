import { RESTORED_JOB_FAILURE_REASON } from "@openmapx/core/jobs";
import { describe, expect, it } from "vitest";
import { createSweepHarness } from "../../__tests__/sweep-harness";
import { createJobProbe, JOB_FAILURE_WINDOW_MS, type JobRow, jobReadings } from "../job-probes";

const NOW = new Date("2026-12-01T12:00:00.000Z");
const hoursBefore = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000);
const NOW_MINUS_1H = hoursBefore(1);
const NOW_MINUS_2H = hoursBefore(2);

const row = (over: Partial<JobRow>): JobRow => ({
  id: "j1",
  source: "application",
  type: "service.restart",
  status: "failed",
  finishedAt: NOW_MINUS_1H,
  error: "agent refused",
  initiator: null,
  observationReason: null,
  ...over,
});

describe("jobReadings", () => {
  it("groups failures by type, carries the job id and lets a later success clear it", () => {
    expect(
      jobReadings([row({ id: "j1" }), row({ id: "j0", finishedAt: NOW_MINUS_2H })], NOW, new Set())
        .readings,
    ).toEqual([
      expect.objectContaining({
        key: "job-failed:application:service.restart",
        kind: "bad",
        rule: { raiseAfter: 1, clearAfter: 1 },
        item: expect.objectContaining({
          severity: "warning",
          clearance: "acknowledge",
          occurrenceRef: "j1",
          title: "service.restart failed",
          detail: "agent refused",
          action: {
            label: "Open job",
            href: "/admin/activity?tab=jobs&job=j1&jobSource=application",
          },
        }),
      }),
    ]);
    expect(
      jobReadings(
        [row({ id: "j2", status: "succeeded" }), row({ id: "j1", finishedAt: NOW_MINUS_2H })],
        NOW,
        new Set(),
      ).readings[0],
    ).toMatchObject({ kind: "good" });
    expect(
      jobReadings(
        [row({ source: "data-manager", type: "transit.sync", status: "partially_succeeded" })],
        NOW,
        new Set(),
      ).readings[0],
    ).toMatchObject({ kind: "good", key: "job-failed:data-manager:transit.sync" });
  });

  it("gives no reading when the newest job was cancelled, and keeps its key", () => {
    const out = jobReadings(
      [row({ id: "j2", status: "cancelled" }), row({ id: "j1", finishedAt: NOW_MINUS_2H })],
      NOW,
      new Set(["job-failed:application:service.restart"]),
    );
    expect(out).toEqual({ readings: [], gone: [] });
  });

  it("cuts a long error to the detail's length", () => {
    const [reading] = jobReadings([row({ error: "x".repeat(5_000) })], NOW, new Set()).readings;
    expect(reading?.kind === "bad" && reading.item.detail?.length).toBe(2_000);
    const [plain] = jobReadings([row({ error: null })], NOW, new Set()).readings;
    expect(plain?.kind === "bad" && "detail" in plain.item).toBe(false);
  });

  it("skips own-attention types, watchdog jobs, restored-job failures and diagnostics", () => {
    const rows = [
      row({ type: "backup.schedule.run" }),
      row({ type: "backup.copy.run" }),
      row({ initiator: "watchdog" }),
      row({ type: "data.operation.run", error: RESTORED_JOB_FAILURE_REASON }),
      row({ type: "system.diagnostics.collect" }),
    ];
    expect(jobReadings(rows, NOW, new Set()).readings).toEqual([]);
  });

  it("forgets a failure older than seven days", () => {
    expect(jobReadings([], NOW, new Set(["job-failed:application:service.restart"])).gone).toEqual([
      "job-failed:application:service.restart",
    ]);
    const old = row({ finishedAt: new Date(NOW.getTime() - JOB_FAILURE_WINDOW_MS - 1) });
    expect(jobReadings([old], NOW, new Set(["job-failed:application:service.restart"]))).toEqual({
      readings: [],
      gone: ["job-failed:application:service.restart"],
    });
  });

  it("includes cancellation pending recovery", () => {
    expect(
      jobReadings(
        [
          row({
            status: "cancel_pending",
            finishedAt: null,
            observationReason: "recovery_required",
          }),
        ],
        NOW,
        new Set(),
      ).readings,
    ).toMatchObject([{ key: "job-recovery-required:j1" }]);
  });
  it("keeps a data job in recovery until it is settled and says what Data Manager waits for", () => {
    const unsettled = [
      { status: "interrupted", finishedAt: null },
      { status: "cancel_pending", finishedAt: null },
      { status: "cancelled", observationReason: "recovery_required" },
    ];
    const readings = unsettled.flatMap(
      (over) =>
        jobReadings(
          [row({ source: "data-manager", type: "transit-sync", ...over })],
          NOW,
          new Set(),
        ).readings,
    );
    expect(readings).toHaveLength(3);
    for (const reading of readings) {
      expect(reading).toMatchObject({
        key: "job-recovery-required:j1",
        kind: "bad",
        item: {
          code: "job-recovery-required",
          params: { type: "transit-sync", source: "data-manager" },
          detail: expect.stringContaining("openmapx services logs data-manager"),
        },
      });
      // Data Manager refuses `control resolve` for its own jobs.
      expect(JSON.stringify(reading)).not.toContain("control resolve");
    }
  });
  it("raises recovery per job, for parked admin jobs and interrupted data jobs", () => {
    const out = jobReadings(
      [
        row({
          id: "a",
          status: "running",
          finishedAt: null,
          observationReason: "recovery_required",
        }),
        row({ id: "b", status: "running", finishedAt: null, observationReason: "transport" }),
        row({
          id: "c",
          source: "data-manager",
          type: "transit.sync",
          status: "interrupted",
          finishedAt: null,
        }),
      ],
      NOW,
      new Set(["job-recovery-required:d"]),
    );
    expect(out.readings.filter((r) => r.kind === "bad").map((r) => r.key)).toEqual([
      "job-recovery-required:a",
      "job-recovery-required:c",
    ]);
    expect(out.gone).toEqual(["job-recovery-required:d"]);
    const [parked] = out.readings;
    expect(parked).toMatchObject({
      kind: "bad",
      rule: { raiseAfter: 1, clearAfter: 1 },
      item: {
        severity: "critical",
        title: "A job needs recovery: service.restart",
        action: { href: "/admin/activity?tab=jobs&job=a&jobSource=application" },
      },
    });
    expect(parked?.kind === "bad" && parked.item.detail).toContain("openmapx control status");
    expect(parked?.kind === "bad" && parked.item.detail).toContain(
      "openmapx control resolve --op <key> --as committed|failed",
    );
    expect(parked?.kind === "bad" && "clearance" in parked.item).toBe(false);
  });

  it("clears recovery once the job left that state", () => {
    const out = jobReadings(
      [
        row({ id: "a", status: "running", finishedAt: null, observationReason: "transport" }),
        row({ id: "c", source: "data-manager", type: "transit.sync", status: "succeeded" }),
      ],
      NOW,
      new Set(["job-recovery-required:a", "job-recovery-required:c"]),
    );
    expect(
      out.readings
        .filter((r) => r.key.startsWith("job-recovery-required:"))
        .map((r) => [r.key, r.kind]),
    ).toEqual([
      ["job-recovery-required:a", "good"],
      ["job-recovery-required:c", "good"],
    ]);
    expect(out.gone).toEqual([]);
  });

  it("skips a type that cannot form an attention key", () => {
    expect(jobReadings([row({ type: "Odd Type" })], NOW, new Set()).readings).toEqual([]);
  });
});

describe("createJobProbe", () => {
  it("raises a failure once per occurrence and resolves it after a success", async () => {
    let rows: JobRow[] = [row({ id: "j1" })];
    const probe = createJobProbe(async () => rows);
    const harness = createSweepHarness({ now: NOW });
    await harness.run([probe]);
    expect(harness.raised.map((item) => [item.key, item.occurrenceRef])).toEqual([
      ["job-failed:application:service.restart", "j1"],
    ]);
    rows = [row({ id: "j2", status: "succeeded" }), row({ id: "j1", finishedAt: NOW_MINUS_2H })];
    await harness.run([probe]);
    expect(harness.resolved).toEqual(["job-failed:application:service.restart"]);
  });

  it("keeps the state when the jobs cannot be read", async () => {
    const probe = createJobProbe(async () => {
      throw new Error("database down");
    });
    const harness = createSweepHarness({ items: ["job-failed:application:service.restart"] });
    await harness.run([probe]);
    expect(harness.resolved).toEqual([]);
  });
});
