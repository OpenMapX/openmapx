import { type AttentionInput, attentionInputSchema } from "@openmapx/core/api-contracts";
import { attentionUpsertStatement } from "@openmapx/core/attention";
import { RESTORED_JOB_FAILURE_REASON } from "@openmapx/core/jobs";
import postgres from "postgres";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeBackupTarget } from "../__tests__/support/fake-backup-target";
import { user } from "../db/schema";
import { privacyAlertRecipients } from "../privacy/request-service";
import { createMigratedPostgresContainer } from "../test/postgres-fixture";
import type { sendMail } from "../utils/email";
import { projectionWith } from "./__tests__/sweep-harness";
import { adminRecipients } from "./admin-recipients";
import type { InspectRead } from "./agent-read-cache";
import { appLogger } from "./app-logger";
import { acknowledgeAttention, listAttention, raiseAttention, resolveAttention } from "./attention";
import {
  dispatchAttentionNotifications,
  enqueueNotifications,
  type NotificationSettings,
  notificationOccurrence,
  type WebhookSender,
} from "./attention-notifications";
import { createDatabaseObservationStore, pruneAttentionState } from "./attention-observations";
import { evaluateBackupAttention } from "./backup-attention";
import {
  observeBackupSchedule,
  readBackupScheduleOrigin,
  readScheduleObservation,
} from "./backup-schedule-observation";
import { applyTargetRetention, readTargetRuns, recordTargetRun } from "./backup-targets/retention";
import { readIntegrationTaskRuns } from "./operations-probes/integration-probes";
import { createJobProbe, jobReadings, readJobRows } from "./operations-probes/job-probes";
import {
  createServiceProbe,
  readLastLifecycleJobs,
  type ServiceProbeInput,
} from "./operations-probes/service-probes";
import { runOperationsSweep, type SweepHooks } from "./operations-sweep";
import {
  createWatchdogHooks,
  databaseWatchdogDeps,
  hasActiveMaintenance,
  hasActiveRestart,
  watchdogRestarts,
} from "./operations-watchdog";

const { defaultWebhookSender } = vi.hoisted(() => ({ defaultWebhookSender: vi.fn() }));
vi.mock("./attention-webhook", async (original) => ({
  ...(await original<typeof import("./attention-webhook")>()),
  sendWebhook: defaultWebhookSender,
}));

const dbDescribe = process.env.OPENMAPX_RUN_DATABASE_TESTS === "1" ? describe : describe.skip;

/** A psql meta-command argument: single-quoted, with psql's backslash escapes. */
const psqlArgument = (value: string) =>
  `'${value.replace(/\\/g, "\\\\").replace(/'/g, "''").replace(/\n/g, "\\n")}'`;

dbDescribe("stored attention list", () => {
  let fixture: Awaited<ReturnType<typeof createMigratedPostgresContainer>>;
  // A postgres.js client without drizzle's pass-through JSON serializers.
  let plain: postgres.Sql;

  beforeAll(async () => {
    fixture = await createMigratedPostgresContainer();
    plain = postgres(fixture.connectionUri, { max: 1 });
  }, 90_000);
  afterAll(async () => {
    await plain?.end({ timeout: 2 });
    await fixture?.stop();
  });

  /**
   * Runs the statement with the psql binary inside the database container, as
   * the host CLI does. `\bind` cannot send NULL, so an absent value is ''.
   */
  async function raiseWithPsql(input: AttentionInput): Promise<string> {
    const { text, values } = attentionUpsertStatement(input);
    const script = `${text}\n\\bind ${values.map((value) => psqlArgument(value ?? "")).join(" ")} \\g\n`;
    await fixture.container.copyContentToContainer([
      { content: script, target: "/tmp/attention-raise.sql" },
    ]);
    const result = await fixture.container.exec([
      "psql",
      "-U",
      "postgres",
      "-d",
      "openmapx_test",
      "-X",
      "-A",
      "-t",
      "-v",
      "ON_ERROR_STOP=1",
      "-f",
      "/tmp/attention-raise.sql",
    ]);
    if (result.exitCode !== 0) throw new Error(`psql failed: ${result.output}`);
    return result.stdout.trim();
  }

  async function raiseWithPlainClient(input: AttentionInput): Promise<string> {
    const { text, values } = attentionUpsertStatement(input);
    const [row] = await plain.unsafe<{ outcome: string }[]>(text, values);
    return row?.outcome ?? "";
  }

  /** Everything stored for `key` apart from the key and the timestamps. */
  async function storedRow(key: string) {
    const [row] = await fixture.sql`
      SELECT severity, source, title, detail, action::text AS action,
        jsonb_typeof(action) AS action_type, clearance, occurrence_ref,
        acknowledged_at IS NOT NULL AS acknowledged
      FROM attention_item WHERE key = ${key}`;
    return row;
  }
  beforeEach(async () => {
    await fixture.sql`DELETE FROM attention_notification`;
    await fixture.sql`DELETE FROM attention_item`;
  });

  it("queues inserts and escalations only, due five minutes after creation", async () => {
    const disk = {
      key: "storage-low:data",
      severity: "warning",
      source: "operations",
      title: "Disk low",
    } as const;
    await raiseAttention(disk, fixture.db);
    await raiseAttention(disk, fixture.db);
    await raiseAttention({ ...disk, detail: "Changed" }, fixture.db);
    await raiseAttention({ ...disk, severity: "critical" }, fixture.db);
    await raiseAttention({ ...disk, key: "information", severity: "info" }, fixture.db);
    const rows = await fixture.sql`
      SELECT channel, severity, status, attempts, occurrence,
        extract(epoch FROM due_at - created_at)::integer AS delay
      FROM attention_notification ORDER BY severity DESC, channel`;
    expect(rows).toEqual([
      ...["warning", "critical"].flatMap((severity) =>
        ["email", "webhook"].map((channel) => ({
          channel,
          severity,
          status: "pending",
          attempts: 0,
          delay: 300,
          occurrence: expect.stringMatching(
            severity === "warning" ? /\|warning$/ : /\|critical\|\d{4}-\d\d-\d\dT[\d:.]+Z$/,
          ),
        })),
      ),
    ]);
  });

  it("queues a new occurrence and remains idempotent under concurrent raises", async () => {
    const input = {
      key: "job-failed:demo",
      severity: "warning",
      source: "operations",
      title: "Failed",
      occurrenceRef: "first",
    } as const;
    await Promise.all([raiseAttention(input, fixture.db), raiseAttention(input, fixture.db)]);
    expect(await fixture.sql`SELECT id FROM attention_notification`).toHaveLength(2);
    await fixture.sql`UPDATE attention_item SET raised_at = '2026-01-01T00:00:00Z' WHERE key = ${input.key}`;
    await fixture.sql`UPDATE attention_notification SET occurrence = '2026-01-01T00:00:00.000Z|warning'`;
    await raiseAttention({ ...input, occurrenceRef: "second" }, fixture.db);
    expect(await fixture.sql`SELECT id FROM attention_notification`).toHaveLength(4);
  });

  it("reads no notification setting while raising an item", async () => {
    await fixture.sql`
      INSERT INTO system_secret (key, ciphertext, iv, tag, key_version)
      VALUES ('operations.notifyWebhookUrl', 'unreadable', 'unreadable', 'unreadable', 1)`;
    try {
      await expect(
        raiseAttention(
          { key: "storage-low:secret", severity: "warning", source: "operations", title: "Low" },
          fixture.db,
        ),
      ).resolves.toBe("inserted");
      expect(await fixture.sql`SELECT id FROM attention_notification`).toHaveLength(2);
    } finally {
      await fixture.sql`DELETE FROM system_secret WHERE key = 'operations.notifyWebhookUrl'`;
    }
  });

  it("rolls back both channel rows to the savepoint when one insert fails and keeps the item", async () => {
    const warn = vi.spyOn(appLogger, "add").mockImplementation(() => {});
    await fixture.sql`ALTER TABLE attention_notification ADD CONSTRAINT attention_notification_test_refuse_check CHECK (channel <> 'webhook') NOT VALID`;
    try {
      const input = {
        key: "storage-low:refused",
        severity: "warning",
        source: "operations",
        title: "Low",
      } as const;
      await expect(raiseAttention(input, fixture.db)).resolves.toBe("inserted");
      expect(await fixture.sql`SELECT id FROM attention_notification`).toEqual([]);
      expect(await fixture.sql`SELECT key FROM attention_item`).toEqual([{ key: input.key }]);
      await expect(raiseAttention({ ...input, severity: "critical" }, fixture.db)).resolves.toBe(
        "escalated",
      );
      expect(warn).toHaveBeenCalledExactlyOnceWith({
        level: "warn",
        source: "operations",
        message: "Notification rows for storage-low:refused could not be written: PostgresError",
        time: expect.any(Number),
      });
    } finally {
      await fixture.sql`ALTER TABLE attention_notification DROP CONSTRAINT attention_notification_test_refuse_check`;
      warn.mockRestore();
    }
  });

  it("requeues canceled occurrences only, retaining sent and failed rows", async () => {
    const now = new Date("2026-11-25T10:00:00Z");
    const item = {
      key: "storage-low:data",
      severity: "warning",
      raisedAt: now.toISOString(),
    } as const;
    await enqueueNotifications(fixture.sql, item, ["email", "webhook"], now);
    await fixture.sql`UPDATE attention_notification SET status = 'canceled', attempts = 3, last_error_code = 'acknowledged' WHERE channel = 'email'`;
    await fixture.sql`UPDATE attention_notification SET status = 'sent', attempts = 1, sent_at = now() WHERE channel = 'webhook'`;
    const later = new Date(now.getTime() + 60_000);
    await enqueueNotifications(fixture.sql, item, ["email", "webhook"], later);
    expect(
      await fixture.sql`SELECT channel, status, attempts, last_error_code FROM attention_notification ORDER BY channel`,
    ).toEqual([
      { channel: "email", status: "pending", attempts: 0, last_error_code: null },
      { channel: "webhook", status: "sent", attempts: 1, last_error_code: null },
    ]);
    const [email] =
      await fixture.sql`SELECT occurrence, due_at, created_at FROM attention_notification WHERE channel = 'email'`;
    expect(email?.occurrence).toBe(notificationOccurrence(item));
    expect(new Date(email?.due_at).toISOString()).toBe("2026-11-25T10:06:00.000Z");
    expect(new Date(email?.created_at).toISOString()).toBe(later.toISOString());
    await fixture.sql`UPDATE attention_notification SET status = 'failed'`;
    await enqueueNotifications(fixture.sql, item, ["email", "webhook"], later);
    expect(
      (await fixture.sql`SELECT status FROM attention_notification`).every(
        (row) => row.status === "failed",
      ),
    ).toBe(true);
  });

  it("does not queue a host CLI write or a delivery alert on its failing channel", async () => {
    const input = {
      key: "storage-low:cli",
      severity: "warning",
      source: "operations",
      title: "Low",
    } as const;
    await raiseWithPlainClient(input);
    expect(await fixture.sql`SELECT id FROM attention_notification`).toEqual([]);
    await raiseAttention({ ...input, key: "notification-delivery-failing:email" }, fixture.db);
    expect(await fixture.sql`SELECT channel FROM attention_notification`).toEqual([
      { channel: "webhook" },
    ]);
  });

  it("shares active administrators with addresses between privacy and operational alerts", async () => {
    const now = new Date("2026-11-25T10:00:00Z");
    await fixture.db.insert(user).values([
      {
        id: "recipient-active",
        name: "Active",
        email: "active@example.test",
        role: "admin",
        banned: false,
      },
      {
        id: "recipient-unset-ban",
        name: "Unset",
        email: "unset@example.test",
        role: "admin",
        banned: null,
      },
      {
        id: "recipient-expired",
        name: "Expired",
        email: "expired@example.test",
        role: "admin",
        banned: true,
        banExpires: now,
      },
      {
        id: "recipient-banned",
        name: "Banned",
        email: "banned@example.test",
        role: "admin",
        banned: true,
      },
      {
        id: "recipient-future-ban",
        name: "Future",
        email: "future@example.test",
        role: "admin",
        banned: true,
        banExpires: new Date(now.getTime() + 1),
      },
      { id: "recipient-user", name: "User", email: "user@example.test", role: "user" },
      { id: "recipient-no-address", name: "No address", email: "", role: "admin" },
    ]);
    expect(
      (await adminRecipients(fixture.db, now)).sort((a, b) => a.userId.localeCompare(b.userId)),
    ).toEqual([
      { userId: "recipient-active", email: "active@example.test" },
      { userId: "recipient-expired", email: "expired@example.test" },
      { userId: "recipient-unset-ban", email: "unset@example.test" },
    ]);
    expect((await privacyAlertRecipients(fixture.db, now)).sort()).toEqual([
      "recipient-active",
      "recipient-expired",
      "recipient-unset-ban",
    ]);
  });

  it("keeps one row per key, replaces its text and keeps when it was first raised", async () => {
    const base = { key: "extensions.revoked:demo", source: "extensions" } as const;
    expect(
      await raiseAttention(
        { ...base, severity: "warning", title: "Demo was delisted" },
        fixture.db,
      ),
    ).toBe("inserted");
    const [first] = await listAttention(fixture.db);
    expect(first).toMatchObject({ clearance: "condition", acknowledgedAt: null });
    expect(
      await raiseAttention(
        {
          ...base,
          severity: "critical",
          title: "Demo was disabled",
          detail: "A critical advisory covers version 1.0.0.",
          action: { label: "Open", href: "/admin/extensions/demo" },
        },
        fixture.db,
      ),
    ).toBe("escalated");
    const outcomes = await Promise.all(
      [1, 2, 3].map(() =>
        raiseAttention({ ...base, severity: "critical", title: "Demo was disabled" }, fixture.db),
      ),
    );
    expect(outcomes.sort()).toEqual(["changed", "unchanged", "unchanged"]);
    const items = await listAttention(fixture.db);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      key: base.key,
      severity: "critical",
      title: "Demo was disabled",
      detail: null,
      action: null,
      raisedAt: first?.raisedAt,
    });
  });

  it("writes nothing when a raise changes nothing", async () => {
    const input = {
      key: "same.text",
      severity: "warning",
      source: "test",
      title: "Same",
      detail: "Detail",
    } as const;
    // Microseconds, which the listed millisecond timestamps would hide.
    const storedUpdatedAt = async () =>
      (
        await fixture.sql<{ at: string }[]>`
          SELECT updated_at::text AS at FROM attention_item WHERE key = ${input.key}`
      )[0]?.at;
    await raiseAttention(input, fixture.db);
    const [before] = (await listAttention(fixture.db)).filter((item) => item.key === input.key);
    const storedBefore = await storedUpdatedAt();
    expect(await raiseAttention(input, fixture.db)).toBe("unchanged");
    const [after] = (await listAttention(fixture.db)).filter((item) => item.key === input.key);
    expect(after?.updatedAt).toBe(before?.updatedAt);
    expect(await storedUpdatedAt()).toBe(storedBefore);
    expect(await raiseAttention({ ...input, detail: "Other detail" }, fixture.db)).toBe("changed");
    expect(await storedUpdatedAt()).not.toBe(storedBefore);
    expect(
      await raiseAttention({ ...input, severity: "info", detail: "Other detail" }, fixture.db),
    ).toBe("changed");
  });

  it("keeps an acknowledged condition item listed and quiet until it escalates", async () => {
    const disk = {
      key: "storage-low:data",
      severity: "warning",
      source: "operations",
      title: "Disk space low (data)",
    } as const;
    await raiseAttention(disk, fixture.db);
    await raiseAttention(
      {
        key: "storage-low:state",
        severity: "warning",
        source: "operations",
        title: "Disk space low (state)",
      },
      fixture.db,
    );
    await fixture.sql`UPDATE attention_notification SET status = 'sent', sent_at = now() WHERE channel = 'webhook'`;
    expect(await acknowledgeAttention(disk.key, fixture.db)).toBe(true);
    expect(await acknowledgeAttention("never.raised", fixture.db)).toBe(false);
    expect(
      await fixture.sql`SELECT channel, status FROM attention_notification WHERE attention_key = ${disk.key} ORDER BY 1`,
    ).toEqual([
      { channel: "email", status: "canceled" },
      { channel: "webhook", status: "sent" },
    ]);
    const keys = (await listAttention(fixture.db)).map((item) => item.key);
    expect(keys.indexOf("storage-low:state")).toBeLessThan(keys.indexOf(disk.key));
    expect(
      await raiseAttention({ ...disk, title: "Disk space still low (data)" }, fixture.db),
    ).toBe("unchanged");
    const [muted] = (await listAttention(fixture.db)).filter((item) => item.key === disk.key);
    expect(muted).toMatchObject({
      title: disk.title,
      clearance: "condition",
      acknowledgedAt: expect.any(String),
    });
    expect(await raiseAttention({ ...disk, severity: "critical" }, fixture.db)).toBe("escalated");
    const [escalated] = (await listAttention(fixture.db)).filter((item) => item.key === disk.key);
    expect(escalated).toMatchObject({
      severity: "critical",
      acknowledgedAt: null,
      raisedAt: muted?.raisedAt,
    });
  });

  it("hides an acknowledged acknowledge item until a new occurrence", async () => {
    const job = {
      key: "job-failed:application:service.restart",
      severity: "warning",
      source: "operations",
      title: "Restart failed",
      clearance: "acknowledge",
    } as const;
    expect(await raiseAttention({ ...job, occurrenceRef: "job-1" }, fixture.db)).toBe("inserted");
    const [first] = (await listAttention(fixture.db)).filter((item) => item.key === job.key);
    expect(first).toMatchObject({ clearance: "acknowledge", acknowledgedAt: null });
    expect(await acknowledgeAttention(job.key, fixture.db)).toBe(true);
    expect((await listAttention(fixture.db)).map((item) => item.key)).not.toContain(job.key);
    expect(
      await raiseAttention(
        { ...job, occurrenceRef: "job-1", title: "Restart failed again" },
        fixture.db,
      ),
    ).toBe("unchanged");
    expect(await raiseAttention({ ...job, occurrenceRef: "job-2" }, fixture.db)).toBe("inserted");
    const [second] = (await listAttention(fixture.db)).filter((item) => item.key === job.key);
    expect(second?.acknowledgedAt).toBeNull();
    expect(Date.parse(second?.raisedAt ?? "")).toBeGreaterThanOrEqual(
      Date.parse(first?.raisedAt ?? ""),
    );
  });

  it("lets the host write an item with the statement alone", async () => {
    const { text, values } = attentionUpsertStatement({
      key: "host.written",
      severity: "critical",
      source: "updates",
      title: "Update incomplete",
    });
    expect(await fixture.sql.unsafe(text, values)).toEqual([{ outcome: "inserted" }]);
    expect(await fixture.sql.unsafe(text, values)).toEqual([{ outcome: "unchanged" }]);
    expect((await listAttention(fixture.db)).map((item) => item.key)).toContain("host.written");
  });

  const minimal = { severity: "critical", source: "updates", title: "Update incomplete" } as const;
  const full = {
    severity: "warning",
    source: "operations",
    title: "Restart of 'demo' failed…",
    detail: 'The service did not come back.\nIt said "no".',
    action: { label: "Open", href: "/admin/activity?job=7" },
    clearance: "acknowledge",
    occurrenceRef: "job-7",
  } as const;

  for (const [client, raise] of [
    ["a postgres.js client without drizzle", raiseWithPlainClient],
    ["psql with \\bind", raiseWithPsql],
  ] as const) {
    it(`writes the same row and outcome through ${client} as through the service`, async () => {
      for (const [name, input] of [
        ["minimal", minimal],
        ["full", full],
      ] as const) {
        const service = `by-service.${name}`;
        const host = `by-host.${name}`;
        expect(await raiseAttention({ ...input, key: service }, fixture.db)).toBe("inserted");
        expect(await raise({ ...input, key: host })).toBe("inserted");
        expect(await storedRow(host)).toEqual(await storedRow(service));
        expect((await storedRow(host))?.action_type).toBe("action" in input ? "object" : null);
        expect(await raise({ ...input, key: host })).toBe("unchanged");
        // The other writer sees the same row, so neither rewrites it.
        expect(await raiseAttention({ ...input, key: host }, fixture.db)).toBe("unchanged");
        expect(await raise({ ...input, key: service })).toBe("unchanged");
        expect(await raise({ ...input, key: host, severity: "critical", title: "Worse" })).toBe(
          input.severity === "critical" ? "changed" : "escalated",
        );
        expect(await raise({ ...input, key: host, occurrenceRef: "job-8" })).toBe("inserted");
      }
    });
  }

  it("lists critical items first and forgets a resolved one", async () => {
    await raiseAttention(
      { key: "a.info", severity: "info", source: "test", title: "Info" },
      fixture.db,
    );
    await raiseAttention(
      { key: "b.critical", severity: "critical", source: "test", title: "Critical" },
      fixture.db,
    );
    await raiseAttention(
      { key: "c.warning", severity: "warning", source: "test", title: "Warning" },
      fixture.db,
    );
    const keys = (await listAttention(fixture.db)).map((item) => item.key);
    expect(keys.indexOf("b.critical")).toBeLessThan(keys.indexOf("c.warning"));
    expect(keys.indexOf("c.warning")).toBeLessThan(keys.indexOf("a.info"));
    await resolveAttention("b.critical", fixture.db);
    await resolveAttention("never.raised", fixture.db);
    expect((await listAttention(fixture.db)).map((item) => item.key)).not.toContain("b.critical");
  });

  it("stores an item whose text is too long, shortened", async () => {
    await raiseAttention(
      {
        key: "long.text",
        severity: "warning",
        source: "test",
        title: "T".repeat(500),
        detail: "D".repeat(5_000),
      },
      fixture.db,
    );
    const item = (await listAttention(fixture.db)).find((entry) => entry.key === "long.text");
    expect(item?.title).toHaveLength(200);
    expect(item?.title.endsWith("…")).toBe(true);
    expect(item?.detail).toHaveLength(2_000);
    expect(item?.detail?.endsWith("…")).toBe(true);
  });

  it("refuses an item it could not show safely", async () => {
    await expect(
      raiseAttention(
        {
          key: "x",
          severity: "info",
          source: "test",
          title: "T",
          action: { label: "Open", href: "https://example.org/" },
        },
        fixture.db,
      ),
    ).rejects.toThrow();
    await expect(
      raiseAttention({ key: "x", severity: "info", source: "test", title: "" }, fixture.db),
    ).rejects.toThrow();
    await expect(
      raiseAttention(
        { key: "Has Spaces", severity: "info", source: "test", title: "T" },
        fixture.db,
      ),
    ).rejects.toThrow();
    await expect(
      raiseAttention(
        { key: "x", severity: "info", source: "test", title: "T", occurrenceRef: "r".repeat(129) },
        fixture.db,
      ),
    ).rejects.toThrow();
  });

  describe("observations", () => {
    beforeEach(async () => {
      await fixture.sql`DELETE FROM attention_observation`;
      await fixture.sql`DELETE FROM admin_job`;
    });

    it("keeps the original backup cutoff through account removal, a long pause and pruning", async () => {
      const setup = new Date("2026-01-02T03:00:00Z");
      const resumed = new Date("2026-02-01T04:30:00Z");
      await fixture.sql`
        INSERT INTO attention_observation (key, since, updated_at)
        VALUES ('backup-schedule-origin', ${setup.toISOString()}, ${setup.toISOString()})`;
      expect(await readBackupScheduleOrigin(fixture.db)).toEqual(setup);
      await fixture.db.insert(user).values({
        id: "backup-owner",
        email: "backup-owner@example.org",
        name: "Owner",
        createdAt: new Date("2026-01-02T08:00:00Z"),
      });
      await observeBackupSchedule(false, setup, fixture.db);
      await fixture.sql`DELETE FROM "user" WHERE id = 'backup-owner'`;
      await pruneAttentionState(resumed, fixture.db);
      await observeBackupSchedule(true, resumed, fixture.db);
      expect(await readScheduleObservation(fixture.db)).toEqual({
        enabled: true,
        since: resumed.toISOString(),
      });
      expect(await readBackupScheduleOrigin(fixture.db)).toEqual(setup);
    });

    async function insertJob(job: {
      type: string;
      status: string;
      payload: unknown;
      result?: unknown;
      startedAt?: Date;
    }): Promise<string> {
      const [row] = await fixture.sql<{ id: string }[]>`
        INSERT INTO admin_job (type, status, payload, result, started_at)
        VALUES (${job.type}, ${job.status}, ${JSON.stringify(job.payload)}::jsonb,
          ${job.result === undefined ? null : JSON.stringify(job.result)}::jsonb,
          ${job.status === "queued" ? null : (job.startedAt ?? new Date()).toISOString()}::timestamptz)
        RETURNING id`;
      if (!row) throw new Error("no job");
      return row.id;
    }

    it("stores, reads by prefix and removes observations, and lists item keys by prefix", async () => {
      const store = createDatabaseObservationStore(fixture.db);
      const since = new Date(Date.now() - 60_000);
      await store.write({
        key: "storage-low:data",
        badCount: 2,
        goodCount: 0,
        since,
        data: { x: 1 },
      });
      await store.write({
        key: "service-stopped:web",
        badCount: 1,
        goodCount: 0,
        since,
        data: null,
      });
      await store.write({
        key: "storage-low:data",
        badCount: 3,
        goodCount: 0,
        since,
        data: { x: 2 },
      });
      expect(await store.read(["storage-low:"])).toEqual(
        new Map([
          [
            "storage-low:data",
            { key: "storage-low:data", badCount: 3, goodCount: 0, since, data: { x: 2 } },
          ],
        ]),
      );
      expect([...(await store.read(["storage-low:", "service-"])).keys()].sort()).toEqual([
        "service-stopped:web",
        "storage-low:data",
      ]);
      expect((await store.read([])).size).toBe(0);
      await store.remove("storage-low:data");
      expect([...(await store.read(["storage-low:", "service-"])).keys()]).toEqual([
        "service-stopped:web",
      ]);

      for (const key of ["storage-low:docker", "service-unhealthy:web", "backup-stale"])
        await raiseAttention(
          { key, severity: "warning", source: "operations", title: key },
          fixture.db,
        );
      expect([...(await store.itemKeys(["storage-low:", "service-unhealthy:"]))].sort()).toEqual([
        "service-unhealthy:web",
        "storage-low:docker",
      ]);
      expect((await store.itemKeys([])).size).toBe(0);
    });

    it("prunes old observations, old acknowledged items and old settled notifications", async () => {
      const store = createDatabaseObservationStore(fixture.db);
      await store.write({ key: "a", badCount: 2, goodCount: 0, since: new Date(), data: { x: 1 } });
      await store.write({ key: "b", badCount: 1, goodCount: 0, since: new Date(), data: null });
      await fixture.sql`
        UPDATE attention_observation SET updated_at = now() - interval '8 days' WHERE key = 'a'`;

      const acknowledged = {
        severity: "warning",
        source: "operations",
        title: "Failed",
        clearance: "acknowledge",
        occurrenceRef: "job-1",
      } as const;
      await raiseAttention({ ...acknowledged, key: "job-failed:application:x" }, fixture.db);
      await raiseAttention({ ...acknowledged, key: "job-failed:application:y" }, fixture.db);
      await raiseAttention(
        { key: "storage-low:docker", severity: "warning", source: "operations", title: "Low" },
        fixture.db,
      );
      for (const key of [
        "job-failed:application:x",
        "job-failed:application:y",
        "storage-low:docker",
      ])
        await acknowledgeAttention(key, fixture.db);
      await fixture.sql`
        UPDATE attention_item SET acknowledged_at = now() - interval '8 days'
        WHERE key IN ('job-failed:application:x', 'storage-low:docker')`;

      await fixture.sql`DELETE FROM attention_notification`;
      const notification = async (key: string, status: string, age: string) =>
        fixture.sql`
          INSERT INTO attention_notification
            (attention_key, occurrence, channel, severity, status, due_at, updated_at)
          VALUES (${key}, 'o', 'email', 'warning', ${status}, now(), now() - ${age}::interval)`;
      await notification("k", "sent", "31 days");
      await notification("pending-old", "pending", "31 days");
      await notification("sent-recent", "sent", "29 days");

      expect(await pruneAttentionState(new Date(), fixture.db)).toEqual({
        observations: 1,
        acknowledged: 1,
        notifications: 1,
      });
      expect(
        (await fixture.sql<{ key: string }[]>`SELECT key FROM attention_observation`).map(
          (r) => r.key,
        ),
      ).toEqual(["b"]);
      expect(
        (await fixture.sql<{ key: string }[]>`SELECT key FROM attention_item ORDER BY key`).map(
          (r) => r.key,
        ),
      ).toEqual(["job-failed:application:y", "storage-low:docker"]);
      expect(
        (
          await fixture.sql<{ key: string }[]>`
            SELECT attention_key AS key FROM attention_notification ORDER BY attention_key`
        ).map((r) => r.key),
      ).toEqual(["pending-old", "sent-recent"]);
    });

    it("finds the newest finished lifecycle job of each service, batches included", async () => {
      const finished = async (
        type: string,
        status: string,
        payload: unknown,
        minutesAgo: number,
      ) => {
        const id = await insertJob({ type, status: "running", payload });
        await fixture.sql`
          UPDATE admin_job SET status = ${status},
            finished_at = now() - ${`${minutesAgo} minutes`}::interval
          WHERE id = ${id}`;
      };
      await finished("service.stop", "succeeded", { service: "photon" }, 50);
      await finished("service.start", "failed", { service: "photon" }, 40);
      await finished(
        "service.batch.run",
        "succeeded",
        { action: "stop", serviceIds: ["photon", "otp"], all: false },
        30,
      );
      await finished("service.restart", "succeeded", { service: "otp" }, 20);
      await finished(
        "service.batch.run",
        "succeeded",
        { action: "restart", serviceIds: ["valhalla"], all: false },
        10,
      );
      await finished(
        "service.batch.run",
        "succeeded",
        { action: "stop", serviceIds: [], all: true },
        5,
      );
      await insertJob({ type: "service.start", status: "running", payload: { service: "redis" } });

      const jobs = await readLastLifecycleJobs(["photon", "otp", "redis", "web"], fixture.db);
      expect(
        Object.fromEntries(
          [...jobs].map(([service, job]) => [service, `${job.type}:${job.status}`]),
        ),
      ).toEqual({
        photon: "service.stop:succeeded",
        otp: "service.stop:succeeded",
        redis: "service.stop:succeeded",
        web: "service.stop:succeeded",
      });
      await fixture.sql`DELETE FROM admin_job WHERE payload -> 'all' = 'true'::jsonb`;
      const withoutAll = await readLastLifecycleJobs(["photon", "otp", "redis"], fixture.db);
      expect(
        Object.fromEntries(
          [...withoutAll].map(([service, job]) => [service, `${job.type}:${job.status}`]),
        ),
      ).toEqual({ photon: "service.stop:succeeded", otp: "service.restart:succeeded" });
      expect(withoutAll.get("photon")?.finishedAt).toMatch(/Z$/);
    });

    it("counts the services a failed batch completed, and batch restarts and starts", async () => {
      const finished = async (payload: unknown, status: string, result: unknown, ago: number) => {
        const id = await insertJob({
          type: "service.batch.run",
          status: "running",
          payload,
          result,
        });
        await fixture.sql`
          UPDATE admin_job SET status = ${status},
            finished_at = now() - ${`${ago} minutes`}::interval
          WHERE id = ${id}`;
      };
      await finished(
        { action: "stop", serviceIds: ["web", "redis"], all: false },
        "failed",
        { action: "stop", completedServiceIds: ["web"], failedServiceIds: [] },
        30,
      );
      await finished(
        { action: "restart", serviceIds: ["photon"], all: false },
        "succeeded",
        {},
        20,
      );
      await finished({ action: "start", serviceIds: ["otp"], all: false }, "succeeded", {}, 10);

      const jobs = await readLastLifecycleJobs(["web", "redis", "photon", "otp"], fixture.db);
      expect(
        Object.fromEntries(
          [...jobs].map(([service, job]) => [service, `${job.type}:${job.status}`]),
        ),
      ).toEqual({
        web: "service.stop:succeeded",
        redis: "service.stop:failed",
        photon: "service.restart:succeeded",
        otp: "service.start:succeeded",
      });
    });

    /** A job that ran and ended `status` the given minutes ago. */
    async function finishedJob(
      type: string,
      status: string,
      minutesAgo: number,
      payload: unknown = {},
    ): Promise<string> {
      const id = await insertJob({ type, status: "running", payload });
      await fixture.sql`
        UPDATE admin_job SET status = ${status}, error = ${status === "failed" ? "agent refused" : null},
          finished_at = now() - ${`${minutesAgo} minutes`}::interval
        WHERE id = ${id}`;
      return id;
    }

    it("does not raise an acknowledged failure again, and raises the next one", async () => {
      const key = "job-failed:application:service.restart";
      const sweepOnce = () =>
        runOperationsSweep({
          probes: [createJobProbe((now) => readJobRows(now, fixture.db))],
          store: createDatabaseObservationStore(fixture.db),
          attention: {
            raise: (input) => raiseAttention(input, fixture.db),
            resolve: (resolved) => resolveAttention(resolved, fixture.db),
          },
          pause: { paused: false, since: null },
          selfHosted: true,
          now: new Date(),
          signal: new AbortController().signal,
        });
      await finishedJob("service.restart", "failed", 60, { service: "photon" });
      await sweepOnce();
      expect(await listAttention(fixture.db)).toEqual([
        expect.objectContaining({ key, severity: "warning", clearance: "acknowledge" }),
      ]);
      expect(await acknowledgeAttention(key, fixture.db)).toBe(true);
      await sweepOnce();
      expect(await listAttention(fixture.db)).toEqual([]);
      const next = await finishedJob("service.restart", "failed", 1, { service: "photon" });
      await sweepOnce();
      expect(await listAttention(fixture.db)).toEqual([
        expect.objectContaining({ key, acknowledgedAt: null }),
      ]);
      const [stored] = await fixture.sql<{ occurrence_ref: string }[]>`
        SELECT occurrence_ref FROM attention_item WHERE key = ${key}`;
      expect(stored?.occurrence_ref).toBe(next);
    });

    it("reads the jobs of the last week, running jobs with an observation and interrupted data jobs", async () => {
      const failed = await finishedJob("service.restart", "failed", 2 * 24 * 60, {
        service: "photon",
        initiator: "watchdog",
      });
      await finishedJob("service.start", "succeeded", 8 * 24 * 60, { service: "photon" });
      const parked = await insertJob({
        type: "service.apply",
        status: "running",
        payload: { service: "otp" },
        result: { observation: { reason: "recovery_required" } },
      });
      await insertJob({ type: "service.stop", status: "running", payload: { service: "otp" } });
      await insertJob({ type: "service.stop", status: "queued", payload: { service: "web" } });

      await fixture.sql`DELETE FROM data_manager.job`;
      let dataJobs = 0;
      /** A data job; an unfinished one carries an execution row, as the table requires. */
      const insertDataJob = async (job: {
        kind: string;
        status: string;
        minutesAgo: number | null;
        metadata?: unknown;
      }): Promise<string> => {
        dataJobs += 1;
        const execution = job.minutesAgo === null ? "{}" : null;
        const [row] = await fixture.sql<{ id: string }[]>`
          INSERT INTO data_manager.job (kind, status, trigger, metadata, operation_key,
            operation_fingerprint, execution_fingerprint, admitted_at, deadline_at, finished_at,
            execution_input, execution_state, execution_ref, execution_admission, execution_progress)
          VALUES (${job.kind}, ${job.status}, 'cron',
            ${job.metadata === undefined ? null : JSON.stringify(job.metadata)}::jsonb,
            ${`opk1_readjobrowscase${String(dataJobs).padStart(4, "0")}`},
            ${"a".repeat(64)}, ${"b".repeat(64)}, now() - interval '1 day', now() + interval '1 day',
            now() - ${job.minutesAgo === null ? null : `${job.minutesAgo} minutes`}::interval,
            '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, ${execution}::jsonb, ${execution}::jsonb)
          RETURNING id`;
        if (!row) throw new Error("no data job");
        return row.id;
      };
      try {
        const restored = await insertDataJob({
          kind: "transit-sync",
          status: "failed",
          minutesAgo: 30,
          metadata: { failureReason: RESTORED_JOB_FAILURE_REASON },
        });
        const partial = await insertDataJob({
          kind: "overture-import",
          status: "partially_succeeded",
          minutesAgo: 20,
        });
        const interrupted = await insertDataJob({
          kind: "download-osm",
          status: "interrupted",
          minutesAgo: null,
        });
        await insertDataJob({ kind: "download-osm", status: "running", minutesAgo: null });
        await insertDataJob({ kind: "transit-sync", status: "succeeded", minutesAgo: 8 * 24 * 60 });

        const rows = await readJobRows(new Date(), fixture.db);
        const dataRow = (id: string, type: string, status: string, error: string | null) => ({
          id,
          source: "data-manager",
          type,
          status,
          finishedAt: status === "interrupted" ? null : expect.any(Date),
          error,
          initiator: null,
          observationReason: null,
        });
        expect(rows.sort((a, b) => a.type.localeCompare(b.type))).toEqual([
          dataRow(interrupted, "download-osm", "interrupted", null),
          dataRow(partial, "overture-import", "partially_succeeded", null),
          {
            id: parked,
            source: "application",
            type: "service.apply",
            status: "running",
            finishedAt: null,
            error: null,
            initiator: null,
            observationReason: "recovery_required",
          },
          {
            id: failed,
            source: "application",
            type: "service.restart",
            status: "failed",
            finishedAt: expect.any(Date),
            error: "agent refused",
            initiator: "watchdog",
            observationReason: null,
          },
          dataRow(restored, "transit-sync", "failed", RESTORED_JOB_FAILURE_REASON),
        ]);
        const failedRow = rows.find((row) => row.id === failed);
        expect(Date.now() - (failedRow?.finishedAt?.getTime() ?? 0)).toBeGreaterThan(
          47 * 3_600_000,
        );
        // The restored failure and the watchdog's job raise nothing.
        expect(
          jobReadings(rows, new Date(), new Set())
            .readings.map((reading) => [reading.key, reading.kind])
            .sort(),
        ).toEqual(
          [
            ["job-failed:data-manager:overture-import", "good"],
            [`job-recovery-required:${interrupted}`, "bad"],
            [`job-recovery-required:${parked}`, "bad"],
          ].sort(),
        );
      } finally {
        await fixture.sql`DELETE FROM data_manager.job`;
      }
    });

    it("reads the three newest finished runs of each scheduled task", async () => {
      await fixture.sql`DELETE FROM integration_task_run`;
      try {
        await fixture.sql`
          INSERT INTO integration_task_run (integration_id, task_name, status, started_at, finished_at)
          VALUES
            ('demo', 'nightly-sync', 'succeeded', now() - interval '4 hours', now() - interval '4 hours'),
            ('demo', 'nightly-sync', 'failed', now() - interval '3 hours', now() - interval '3 hours'),
            ('demo', 'nightly-sync', 'failed', now() - interval '2 hours', now() - interval '2 hours'),
            ('demo', 'nightly-sync', 'failed', now() - interval '1 hour', now() - interval '1 hour'),
            ('demo', 'nightly-sync', 'running', now(), NULL),
            ('demo', 'refresh', 'succeeded', now() - interval '1 hour', now() - interval '1 hour')`;
        const runs = await readIntegrationTaskRuns(fixture.db);
        expect([...runs].sort((a, b) => a.taskName.localeCompare(b.taskName))).toEqual([
          {
            integrationId: "demo",
            taskName: "nightly-sync",
            statuses: ["failed", "failed", "failed"],
          },
          { integrationId: "demo", taskName: "refresh", statuses: ["succeeded"] },
        ]);
      } finally {
        await fixture.sql`DELETE FROM integration_task_run`;
      }
    });
  });

  describe("the watchdog", () => {
    type InspectEntry = Extract<InspectRead, { ok: true }>["result"]["services"][number];
    const restartDecision = {
      available: true,
      execution: "direct",
      reason: null,
      workflow: null,
    } as const;
    const actions: InspectEntry["actions"] = {
      start: restartDecision,
      stop: restartDecision,
      restart: restartDecision,
      update: restartDecision,
      build: restartDecision,
      logs: restartDecision,
      pull: restartDecision,
      apply: restartDecision,
    };
    const services = [
      { id: "photon", enabled: true, dependsOn: [] },
      { id: "otp", enabled: true, dependsOn: [] },
      { id: "dawarich-app", enabled: true, dependsOn: [] },
      { id: "dawarich-sidekiq", enabled: true, dependsOn: ["dawarich-app"] },
    ];
    let start = new Date();
    let minute = 0;
    let jobIds: string[] = [];
    let inspect: InspectRead = { ok: true, result: { services: [] }, at: 0 };
    let hooks: SweepHooks;
    const enqueue = vi.fn(
      async (type: string, payload: Record<string, unknown>, createdBy: null): Promise<string> => {
        const [row] = await fixture.sql<{ id: string }[]>`
          INSERT INTO admin_job (type, status, payload, created_by_user_id)
          VALUES (${type}, 'queued', ${JSON.stringify(payload)}::jsonb, ${createdBy})
          RETURNING id`;
        if (!row) throw new Error("no job");
        jobIds.push(row.id);
        return row.id;
      },
    );
    const clock = () => new Date(start.getTime() + minute * 60_000);
    const enqueued = (index: number) => {
      const id = jobIds[index];
      if (!id) throw new Error(`no job ${index}`);
      return id;
    };
    /** The watchdog of a freshly started API process. */
    const resetModuleState = () => {
      hooks = createWatchdogHooks({
        ...databaseWatchdogDeps(fixture.db),
        enqueue,
        settingOn: async () => true,
        inspect: async () => inspect,
        services: async () => services,
        hostBusy: () => hasActiveMaintenance(fixture.db),
      });
    };

    interface EntryOptions {
      leasedUntil?: string;
      dependencyLeasedUntil?: Record<string, string>;
    }
    const reading =
      (health: "healthy" | "unhealthy") =>
      (serviceId: string, containerId: string, options: EntryOptions = {}): InspectEntry[] => [
        {
          serviceId,
          state: "running",
          actions,
          health,
          containerId,
          ...(options.leasedUntil ? { leasedUntil: options.leasedUntil } : {}),
        },
        ...Object.entries(options.dependencyLeasedUntil ?? {}).map(
          ([id, leasedUntil]): InspectEntry => ({
            serviceId: id,
            state: "running",
            actions,
            health: "healthy",
            containerId: `${id}-container`,
            leasedUntil,
          }),
        ),
      ];
    const healthy = reading("healthy");
    const unhealthy = reading("unhealthy");

    async function sweeps(times: number, entries: InspectEntry[]): Promise<void> {
      for (let i = 0; i < times; i++) {
        const now = clock();
        minute += 1;
        inspect = { ok: true, result: { services: entries }, at: 0 };
        await runOperationsSweep({
          probes: [
            createServiceProbe(
              async (context): Promise<ServiceProbeInput> => ({
                now: context.now,
                selfHosted: true,
                pause: context.pause,
                inspect,
                services,
                lastLifecycleJob: new Map(),
                observations: context.observations,
                storedKeys: context.itemKeys,
              }),
            ),
          ],
          store: createDatabaseObservationStore(fixture.db),
          attention: {
            raise: (input) => raiseAttention(input, fixture.db),
            resolve: (key) => resolveAttention(key, fixture.db),
          },
          pause: { paused: false, since: null },
          selfHosted: true,
          now,
          signal: new AbortController().signal,
          hooks,
        });
      }
    }
    async function item(key: string) {
      const [row] = await fixture.sql<
        { severity: string; clearance: string; occurrenceRef: string | null }[]
      >`
        SELECT severity, clearance, occurrence_ref AS "occurrenceRef"
        FROM attention_item WHERE key = ${key}`;
      return row;
    }
    async function settleWithProtocol(id: string, status: string, protocol: unknown) {
      await fixture.sql`
        UPDATE admin_job SET status = ${status}, started_at = now(), finished_at = now(),
          protocol = ${JSON.stringify(protocol)}::jsonb
        WHERE id = ${id}`;
    }
    const settle = (id: string, status: string) => settleWithProtocol(id, status, {});

    beforeEach(async () => {
      await fixture.sql`DELETE FROM attention_observation`;
      await fixture.sql`DELETE FROM admin_job`;
      start = new Date();
      minute = 0;
      jobIds = [];
      enqueue.mockClear();
      resetModuleState();
    });

    it("restarts after three unhealthy readings, records the job and needs three new readings for the next attempt", async () => {
      await sweeps(1, healthy("photon", "c1"));
      await sweeps(3, unhealthy("photon", "c1"));
      expect(enqueue).toHaveBeenCalledWith(
        "service.restart",
        { service: "photon", initiator: "watchdog", containerId: "c1" },
        null,
      );
      expect(await item("service-watchdog-restarted:photon")).toMatchObject({
        severity: "info",
        clearance: "acknowledge",
        occurrenceRef: enqueued(0),
      });
      const stored = await createDatabaseObservationStore(fixture.db).read(["service-unhealthy:"]);
      expect(stored.get("service-unhealthy:photon")).toMatchObject({
        badCount: 0,
        goodCount: 0,
        data: { containerId: "c1", everHealthy: true },
      });
      await settle(enqueued(0), "succeeded");
      await sweeps(2, unhealthy("photon", "c1"));
      expect(enqueue).toHaveBeenCalledTimes(1);
      await sweeps(1, unhealthy("photon", "c1"));
      expect(enqueue).toHaveBeenCalledTimes(2);
      expect(await item("service-watchdog-restarted:photon")).toMatchObject({
        occurrenceRef: enqueued(1),
      });
    });

    it("uses no budget and raises nothing when the agent refuses as busy", async () => {
      await sweeps(1, healthy("photon", "c1"));
      await sweeps(3, unhealthy("photon", "c1"));
      await settleWithProtocol(enqueued(0), "failed", {
        operations: projectionWith({ phase: "refused", errorClass: "busy" }),
      });
      await sweeps(1, unhealthy("photon", "c1"));
      expect(await watchdogRestarts("photon", clock(), fixture.db)).toEqual({
        counted: 0,
        busyJobIds: [enqueued(0)],
      });
      expect(await item("service-watchdog-restarted:photon")).toBeUndefined();
    });

    it("counts other failures, survives an API restart, and gives up three readings after the last attempt", async () => {
      await sweeps(1, healthy("photon", "c1"));
      for (let attempt = 0; attempt < 3; attempt++) {
        await sweeps(3, unhealthy("photon", "c1"));
        await settle(enqueued(attempt), "failed");
        resetModuleState();
      }
      expect(await watchdogRestarts("photon", clock(), fixture.db)).toEqual({
        counted: 3,
        busyJobIds: [],
      });
      await sweeps(2, unhealthy("photon", "c1"));
      expect(await item("service-watchdog-exhausted:photon")).toBeUndefined();
      await sweeps(1, unhealthy("photon", "c1"));
      expect(enqueue).toHaveBeenCalledTimes(3);
      expect(await item("service-watchdog-exhausted:photon")).toMatchObject({
        severity: "critical",
        clearance: "condition",
      });
      // The service probe rewrites its data on every sweep; the exhaustion stays.
      await sweeps(5, unhealthy("photon", "c1"));
      expect(await item("service-watchdog-exhausted:photon")).toMatchObject({
        severity: "critical",
      });
      await sweeps(9, healthy("photon", "c1"));
      expect(await item("service-unhealthy:photon")).toBeUndefined();
      expect(await item("service-watchdog-exhausted:photon")).toBeDefined();
      await sweeps(1, healthy("photon", "c1"));
      expect(await item("service-watchdog-exhausted:photon")).toBeUndefined();
    });

    it("does not count a restart still queued behind long jobs, and queues no second one", async () => {
      await sweeps(1, healthy("photon", "c1"));
      await sweeps(3, unhealthy("photon", "c1"));
      await sweeps(6, unhealthy("photon", "c1"));
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(await watchdogRestarts("photon", clock(), fixture.db)).toEqual({
        counted: 0,
        busyJobIds: [],
      });
      expect(await hasActiveRestart("photon", fixture.db)).toBe(true);
      expect(await hasActiveRestart("otp", fixture.db)).toBe(false);
    });

    it("never restarts a service whose current container was never healthy, one under any lease, or one whose dependency is leased", async () => {
      await sweeps(10, unhealthy("otp", "c9"));
      await sweeps(1, healthy("photon", "c1"));
      await sweeps(5, unhealthy("photon", "c1", { leasedUntil: "2000-01-01T00:00:00Z" }));
      await sweeps(1, healthy("dawarich-sidekiq", "c3"));
      await sweeps(
        5,
        unhealthy("dawarich-sidekiq", "c3", {
          dependencyLeasedUntil: { "dawarich-app": "2999-01-01T00:00:00Z" },
        }),
      );
      expect(enqueue).not.toHaveBeenCalled();
    });

    it("waits while a job of the maintenance slot is active, but not for an update check", async () => {
      await fixture.sql`
        INSERT INTO admin_job (type, status, payload, started_at)
        VALUES ('system.update', 'running', ${JSON.stringify({ operation: "check" })}::jsonb, now())`;
      expect(await hasActiveMaintenance(fixture.db)).toBe(false);
      await fixture.sql`
        INSERT INTO admin_job (type, status, payload)
        VALUES ('backup.schedule.run', 'queued', '{}'::jsonb)`;
      expect(await hasActiveMaintenance(fixture.db)).toBe(true);
      await sweeps(1, healthy("photon", "c1"));
      await sweeps(4, unhealthy("photon", "c1"));
      expect(enqueue).not.toHaveBeenCalled();
      await fixture.sql`
        UPDATE admin_job SET status = 'succeeded', started_at = now(), finished_at = now()
        WHERE type = 'backup.schedule.run'`;
      await sweeps(1, unhealthy("photon", "c1"));
      expect(enqueue).toHaveBeenCalledTimes(1);
    });
  });

  it("grants the first backup slot time only after observing an off-to-on transition", async () => {
    const start = new Date("2026-12-10T09:00:00Z");
    const enabled = new Date("2026-12-20T11:00:00Z");
    await observeBackupSchedule(true, start, fixture.db);
    expect(await readScheduleObservation(fixture.db)).toBeNull();
    await observeBackupSchedule(false, start, fixture.db);
    expect(await readScheduleObservation(fixture.db)).toEqual({
      enabled: false,
      since: start.toISOString(),
    });
    await pruneAttentionState(enabled, fixture.db);
    await observeBackupSchedule(true, enabled, fixture.db);
    await observeBackupSchedule(true, new Date("2026-12-22T12:00:00Z"), fixture.db);
    expect(await readScheduleObservation(fixture.db)).toEqual({
      enabled: true,
      since: enabled.toISOString(),
    });
    await pruneAttentionState(new Date("2026-12-30T12:00:00Z"), fixture.db);
    expect(await readScheduleObservation(fixture.db)).toEqual({
      enabled: true,
      since: enabled.toISOString(),
    });
    const disabled = new Date("2026-12-30T13:00:00Z");
    await observeBackupSchedule(false, disabled, fixture.db);
    expect(await readScheduleObservation(fixture.db)).toEqual({
      enabled: false,
      since: disabled.toISOString(),
    });
  });

  it("stores a failed target retention run so the next tick in another process raises the item", async () => {
    const failingTarget = fakeBackupTarget();
    failingTarget.failing("list", new Error("Access denied"));
    await applyTargetRetention(
      { id: "backup-target-s3", provider: failingTarget },
      {
        instanceId: "11111111-1111-4111-8111-111111111111",
        retentionDays: 30,
        keepOffHost: 14,
        now: new Date(),
      },
      new AbortController().signal,
      { database: fixture.db },
    ).catch(() => {});
    expect(await fixture.sql`SELECT target_id, ok, error FROM backup_target_run`).toEqual([
      { target_id: "backup-target-s3", ok: false, error: "Access denied" },
    ]);
    // Another process reads only what is stored.
    const targetRuns = await readTargetRuns(fixture.db);
    const { raise } = evaluateBackupAttention({
      now: new Date(),
      scheduleEnabled: false,
      inventory: { backups: [], lastPrune: null, retentionDays: 30 },
      scheduledRuns: [],
      operationRuns: { create: null, delete: null, prune: null },
      copyRuns: [],
      targetRun: targetRuns.find((run) => run.targetId === "backup-target-s3") ?? null,
      targetId: "backup-target-s3",
      recipients: ["age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq"],
      knownTargetIds: targetRuns.map((run) => run.targetId),
    });
    expect(raise.map((input) => input.key)).toEqual(["backup-copy-failed:backup-target-s3"]);

    // A later successful run keeps when the last one failed.
    await recordTargetRun(
      { targetId: "backup-target-s3", finishedAt: new Date(), ok: true, error: null },
      fixture.db,
    );
    expect(
      await fixture.sql`SELECT ok, error, last_failed_at IS NOT NULL AS failed_before FROM backup_target_run`,
    ).toEqual([{ ok: true, error: null, failed_before: true }]);
    const [stored] = await readTargetRuns(fixture.db);
    expect(stored?.lastFailedAt).not.toBeNull();
    await expect(
      fixture.sql`UPDATE backup_target_run SET error = ${"e".repeat(1025)}`,
    ).rejects.toMatchObject({ constraint_name: "backup_target_run_error_length_check" });
  });

  describe("notification delivery", () => {
    const disk = (severity: "warning" | "critical") =>
      ({
        key: "storage-low:data",
        severity,
        source: "operations",
        title: "Disk space low (data)",
      }) as const;
    const unhealthy = (service: string) =>
      ({
        key: `service-unhealthy:${service}`,
        severity: "warning",
        source: "operations",
        title: `Service ${service} is unhealthy`,
      }) as const;
    const deliverable: NotificationSettings = {
      severity: "warning",
      email: true,
      webhookUrl: "https://ntfy.example/t",
      mailConfigured: true,
    };
    const sendEmail = vi.fn<typeof sendMail>();
    const sendWebhook = vi.fn<WebhookSender>();
    const deps = () => ({
      database: fixture.db,
      sendEmail,
      sendWebhook,
      readSettings: async () => deliverable,
    });
    // raiseAttention and the dispatcher both read the faked clock; the
    // database's own now() keeps real time, a second ahead of it.
    const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);

    // The administrators a case inserted, deleted before the next case. The
    // database refuses to remove its last active administrator, so a keeper
    // without an address stays, and earlier blocks' administrators are banned
    // once, without an expiry, so that they receive nothing here. The cases
    // still count only the mail sent to their own `@example.net` recipients.
    const inserted: string[] = [];
    const ownMail = () =>
      sendEmail.mock.calls.map(([mail]) => mail).filter((mail) => mail.to.endsWith("@example.net"));
    const ownRecipients = () =>
      ownMail()
        .map((mail) => mail.to)
        .sort();
    async function insertUsers(rows: (typeof user.$inferInsert)[]) {
      await fixture.db.insert(user).values(rows);
      inserted.push(...rows.map((row) => row.id));
    }
    async function admins(...emails: string[]) {
      await insertUsers(
        emails.map((email, index) => ({
          id: `notify-admin-${index}`,
          name: `Admin ${index}`,
          email,
          role: "admin",
        })),
      );
    }

    beforeAll(async () => {
      await fixture.sql`UPDATE "user" SET email = 'cleared+' || id || '@example.invalid' WHERE email = ''`;
      await fixture.db
        .insert(user)
        .values({ id: "notify-keeper", name: "Keeper", email: "", role: "admin" });
      await fixture.sql`
        UPDATE "user" SET banned = true, ban_expires = NULL
        WHERE role = 'admin' AND id <> 'notify-keeper'`;
    });

    async function rows(filter: { channel?: string; key?: string; severity?: string } = {}) {
      const all = await fixture.sql<
        {
          attention_key: string;
          channel: string;
          severity: string;
          status: string;
          attempts: number;
          last_error_code: string | null;
        }[]
      >`SELECT attention_key, channel, severity, status, attempts, last_error_code
        FROM attention_notification ORDER BY created_at, severity DESC, channel`;
      return all.filter(
        (row) =>
          (!filter.channel || row.channel === filter.channel) &&
          (!filter.key || row.attention_key === filter.key) &&
          (!filter.severity || row.severity === filter.severity),
      );
    }

    const keys = async () =>
      (await fixture.sql<{ key: string }[]>`SELECT key FROM attention_item`).map((row) => row.key);

    beforeEach(async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() - 1_000);
      sendEmail.mockReset().mockResolvedValue(undefined);
      sendWebhook.mockReset().mockResolvedValue({ ok: true });
      if (inserted.length > 0)
        await fixture.sql`DELETE FROM "user" WHERE id IN ${fixture.sql(inserted.splice(0))}`;
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("sends one message at critical when the item escalates inside the delay", async () => {
      await admins("a@example.net");
      await raiseAttention(disk("warning"), fixture.db);
      advance(180_000);
      await raiseAttention(disk("critical"), fixture.db);
      advance(120_000);
      expect(await dispatchAttentionNotifications(deps())).toMatchObject({
        sent: 0,
        canceled: 2,
      });
      expect(await rows({ severity: "warning" })).toEqual([
        expect.objectContaining({ status: "canceled", last_error_code: "superseded" }),
        expect.objectContaining({ status: "canceled", last_error_code: "superseded" }),
      ]);
      advance(180_000);
      expect(await dispatchAttentionNotifications(deps())).toMatchObject({ sent: 2 });
      expect(sendWebhook).toHaveBeenCalledTimes(1);
      expect(sendWebhook.mock.calls[0]?.[0]).toBe("https://ntfy.example/t");
      expect(sendWebhook.mock.calls[0]?.[1].items).toEqual([
        expect.objectContaining({
          key: "storage-low:data",
          severity: "critical",
          title: "Disk space low (data)",
        }),
      ]);
      expect(ownMail()).toEqual([
        expect.objectContaining({
          to: "a@example.net",
          text: expect.stringContaining("Critical: Disk space low (data)"),
        }),
      ]);
    });

    it("notifies an escalation again after a day when the item stayed open in between", async () => {
      await admins("a@example.net");
      await raiseAttention(disk("warning"), fixture.db);
      await raiseAttention(disk("critical"), fixture.db);
      advance(300_000);
      expect(await dispatchAttentionNotifications(deps())).toMatchObject({ sent: 2 });
      expect(await raiseAttention(disk("warning"), fixture.db)).toBe("changed");
      advance(25 * 3_600_000);
      expect(await raiseAttention(disk("critical"), fixture.db)).toBe("escalated");
      expect(await rows({ severity: "critical", channel: "webhook" })).toEqual([
        expect.objectContaining({ status: "sent" }),
        expect.objectContaining({ status: "pending" }),
      ]);
      advance(300_000);
      expect(await dispatchAttentionNotifications(deps())).toMatchObject({ sent: 2 });
      expect(sendWebhook).toHaveBeenCalledTimes(2);
      expect(ownMail()).toHaveLength(2);
      for (const mail of ownMail()) expect(mail.text).toContain("Critical: Disk space low (data)");
    });

    it("rate-limits a repeated escalation within a day", async () => {
      await admins("a@example.net");
      await raiseAttention(disk("critical"), fixture.db);
      advance(300_000);
      await dispatchAttentionNotifications(deps());
      await raiseAttention(disk("warning"), fixture.db);
      advance(3_600_000);
      await raiseAttention(disk("critical"), fixture.db);
      advance(300_000);
      expect(await dispatchAttentionNotifications(deps())).toMatchObject({ sent: 0, canceled: 2 });
      expect(
        (await rows({ severity: "critical" })).map((row) => row.last_error_code ?? row.status),
      ).toEqual(["sent", "sent", "rate-limited", "rate-limited"]);
    });

    it("sends one warning when an escalation drops back inside the delay", async () => {
      await admins("a@example.net");
      await raiseAttention(disk("warning"), fixture.db);
      advance(180_000);
      await raiseAttention(disk("critical"), fixture.db);
      advance(60_000);
      await raiseAttention(disk("warning"), fixture.db);
      advance(60_000);
      expect(await dispatchAttentionNotifications(deps())).toMatchObject({
        sent: 2,
        canceled: 0,
      });
      expect(sendWebhook.mock.calls[0]?.[1].items).toEqual([
        expect.objectContaining({ severity: "warning" }),
      ]);
      expect(ownMail()).toEqual([
        expect.objectContaining({
          to: "a@example.net",
          text: expect.stringContaining("Warning: Disk space low (data)"),
        }),
      ]);
      advance(180_000);
      expect(await dispatchAttentionNotifications(deps())).toMatchObject({
        sent: 0,
        canceled: 2,
      });
      expect((await rows({ severity: "critical" })).map((row) => row.last_error_code)).toEqual([
        "downgraded",
        "downgraded",
      ]);
      expect(sendWebhook).toHaveBeenCalledTimes(1);
      expect(ownMail()).toHaveLength(1);
    });

    it("keeps the webhook delivering when the mail channel throws, and retries the mail to failure", async () => {
      const recipients = vi.fn(async () => {
        throw new Error("recipients unavailable");
      });
      await raiseAttention(disk("warning"), fixture.db);
      advance(300_000);
      expect(await dispatchAttentionNotifications({ ...deps(), recipients })).toMatchObject({
        sent: 1,
        retried: 1,
      });
      expect(await rows({ channel: "email" })).toEqual([
        expect.objectContaining({ status: "retryable", attempts: 1, last_error_code: "ERROR" }),
      ]);
      expect(await rows({ channel: "webhook" })).toEqual([
        expect.objectContaining({ status: "sent" }),
      ]);
      for (const wait of [60_000, 120_000, 240_000, 480_000]) {
        advance(wait);
        await dispatchAttentionNotifications({ ...deps(), recipients });
      }
      expect(await rows({ channel: "email", key: "storage-low:data" })).toEqual([
        expect.objectContaining({ status: "failed", attempts: 5 }),
      ]);
      expect(await keys()).toContain("notification-delivery-failing:email");
    });

    it("stops before the next recipient once aborted, and requeues the claim when stale", async () => {
      await admins("a@example.net", "b@example.net");
      const controller = new AbortController();
      sendEmail.mockImplementation(async () => controller.abort());
      await raiseAttention(disk("warning"), fixture.db);
      await fixture.sql`DELETE FROM attention_notification WHERE channel='webhook'`;
      advance(300_000);
      await dispatchAttentionNotifications({ ...deps(), signal: controller.signal });
      expect(sendEmail).toHaveBeenCalledTimes(1);
      expect(sendWebhook).not.toHaveBeenCalled();
      expect((await rows()).map((row) => [row.channel, row.status])).toEqual([
        ["email", "sending"],
      ]);
      sendEmail.mockReset().mockResolvedValue(undefined);
      advance(301_000);
      expect(await dispatchAttentionNotifications(deps())).toMatchObject({ sent: 1 });
      expect(ownRecipients()).toEqual(["a@example.net", "b@example.net"]);
    });

    it("passes its signal to the webhook and leaves an aborted call's claim to the stale rule", async () => {
      const controller = new AbortController();
      sendWebhook.mockImplementation(async (_url, _batch, options) => {
        controller.abort();
        expect(options?.signal?.aborted).toBe(true);
        throw controller.signal.reason;
      });
      await raiseAttention(disk("warning"), fixture.db);
      advance(300_000);
      await dispatchAttentionNotifications({ ...deps(), signal: controller.signal });
      expect(sendWebhook).toHaveBeenCalledTimes(1);
      expect(
        (await rows({ channel: "webhook" })).map((row) => [row.status, row.last_error_code]),
      ).toEqual([["sending", null]]);
    });

    it("sends nothing for an item that resolves within five minutes", async () => {
      await raiseAttention(disk("warning"), fixture.db);
      await resolveAttention("storage-low:data", fixture.db);
      advance(300_000);
      expect(await dispatchAttentionNotifications(deps())).toMatchObject({
        sent: 0,
        canceled: 2,
      });
      expect((await rows()).map((row) => row.last_error_code)).toEqual(["item-gone", "item-gone"]);
    });

    it("waits five minutes from the second raise when the first occurrence cleared", async () => {
      await admins("a@example.net");
      await raiseAttention(disk("warning"), fixture.db);
      advance(180_000);
      await resolveAttention("storage-low:data", fixture.db);
      advance(60_000);
      await raiseAttention(disk("warning"), fixture.db);
      advance(60_000);
      expect(await dispatchAttentionNotifications(deps())).toMatchObject({ sent: 0, canceled: 2 });
      advance(240_000);
      expect(await dispatchAttentionNotifications(deps())).toMatchObject({ sent: 2 });
    });

    it("batches due items into one mail per recipient and one webhook call", async () => {
      await admins("a@example.net", "b@example.net");
      await insertUsers([
        {
          id: "notify-banned",
          name: "Banned",
          email: "banned@example.net",
          role: "admin",
          banned: true,
        },
      ]);
      await raiseAttention(disk("warning"), fixture.db);
      await raiseAttention(unhealthy("valhalla"), fixture.db);
      advance(300_000);
      expect(await dispatchAttentionNotifications(deps())).toEqual({
        sent: 4,
        retried: 0,
        failed: 0,
        canceled: 0,
      });
      expect(ownRecipients()).toEqual(["a@example.net", "b@example.net"]);
      expect(ownMail()[0]).toMatchObject({
        subject: "[OpenMapX] 2 problems need attention",
        disclosure: { operationCode: "admin-operations-alert" },
      });
      expect(sendWebhook).toHaveBeenCalledTimes(1);
      expect(sendWebhook.mock.calls[0]?.[1].items).toHaveLength(2);
      expect((await rows()).every((row) => row.status === "sent")).toBe(true);
    });

    it("sends a flapping key at most once per channel and day", async () => {
      for (let i = 0; i < 5; i++) {
        await raiseAttention(disk("warning"), fixture.db);
        advance(300_000);
        await dispatchAttentionNotifications(deps());
        await resolveAttention("storage-low:data", fixture.db);
        advance(3_600_000);
      }
      expect(sendWebhook).toHaveBeenCalledTimes(1);
      expect(await rows({ channel: "webhook" })).toHaveLength(5);
      expect(
        (await rows({ channel: "webhook" })).filter(
          (row) => row.last_error_code === "rate-limited",
        ),
      ).toHaveLength(4);
    });

    it("retries a partial email failure after 1, 2, 4 and 8 minutes, then fails and raises on the other channel only", async () => {
      await admins("a@example.net", "b@example.net");
      sendEmail.mockImplementation(async ({ to }) => {
        if (to === "b@example.net") throw new Error("550");
      });
      await raiseAttention(disk("warning"), fixture.db);
      advance(300_000);
      for (const wait of [0, 60_000, 120_000, 240_000, 480_000]) {
        advance(wait);
        await dispatchAttentionNotifications(deps());
      }
      expect(ownMail()).toHaveLength(10);
      expect((await rows({ channel: "email" }))[0]).toMatchObject({
        status: "failed",
        attempts: 5,
        last_error_code: "ERROR",
      });
      expect(await keys()).toContain("notification-delivery-failing:email");
      expect(await rows({ key: "notification-delivery-failing:email" })).toEqual([
        expect.objectContaining({ channel: "webhook", status: "pending" }),
      ]);
    });

    it("resolves the delivery failure of a channel when a batch succeeds", async () => {
      await admins("a@example.net");
      await raiseAttention(
        {
          key: "notification-delivery-failing:email",
          severity: "warning",
          source: "operations",
          title: "Notifications by email are failing",
        },
        fixture.db,
      );
      await raiseAttention(disk("warning"), fixture.db);
      advance(300_000);
      await dispatchAttentionNotifications(deps());
      expect(await keys()).toEqual(["storage-low:data"]);
    });

    it("resolves the delivery failure of a channel the settings turn off", async () => {
      for (const channel of ["email", "webhook"])
        await raiseAttention(
          {
            key: `notification-delivery-failing:${channel}`,
            severity: "warning",
            source: "operations",
            title: `Notifications by ${channel} are failing`,
          },
          fixture.db,
        );
      await dispatchAttentionNotifications({
        ...deps(),
        readSettings: async () => ({ ...deliverable, webhookUrl: null }),
      });
      expect(await keys()).toEqual(["notification-delivery-failing:email"]);
      await dispatchAttentionNotifications({
        ...deps(),
        readSettings: async () => ({ ...deliverable, email: false }),
      });
      expect(await keys()).toEqual([]);
    });

    it("fails an exhausted stale claim without sending a sixth time", async () => {
      await raiseAttention(disk("warning"), fixture.db);
      await fixture.sql`UPDATE attention_notification SET status='sending', attempts=5, updated_at=now()-interval '6 minutes' WHERE channel='webhook'`;
      advance(300_000);
      expect(await dispatchAttentionNotifications(deps())).toMatchObject({ failed: 1 });
      expect(sendWebhook).not.toHaveBeenCalled();
      expect(await rows({ channel: "webhook", key: "storage-low:data" })).toMatchObject([
        { status: "failed", attempts: 5 },
      ]);
    });
    it("does not settle a webhook reclaimed during delivery", async () => {
      await raiseAttention(disk("warning"), fixture.db);
      advance(300_000);
      sendWebhook.mockImplementationOnce(async () => {
        await fixture.sql`UPDATE attention_notification SET attempts=attempts+1 WHERE channel='webhook'`;
        return { ok: true };
      });
      await dispatchAttentionNotifications(deps());
      expect(await rows({ channel: "webhook" })).toMatchObject([
        { status: "sending", attempts: 2 },
      ]);
    });

    it("requeues a stale claim due more than a day ago as too old", async () => {
      await raiseAttention(disk("warning"), fixture.db);
      await fixture.sql`UPDATE attention_notification SET status = 'sending',
        updated_at = now() - interval '6 minutes', due_at = now() - interval '25 hours'`;
      advance(1_000);
      expect(await dispatchAttentionNotifications(deps())).toMatchObject({
        sent: 0,
        canceled: 2,
      });
      expect((await rows()).map((row) => row.last_error_code)).toEqual(["too-old", "too-old"]);
    });

    it("requeues a stale claim, so a mail may be sent twice but never lost", async () => {
      await admins("a@example.net");
      await raiseAttention(disk("warning"), fixture.db);
      advance(300_000);
      await fixture.sql`UPDATE attention_notification SET status = 'sending', updated_at = now() - interval '6 minutes'`;
      await dispatchAttentionNotifications(deps());
      expect(await rows()).toEqual([
        expect.objectContaining({ status: "sent", attempts: 1 }),
        expect.objectContaining({ status: "sent", attempts: 1 }),
      ]);
    });

    it("drops rows from before a restore and rows due more than a day ago", async () => {
      await admins("a@example.net");
      await raiseAttention(disk("warning"), fixture.db);
      advance(60_000);
      const { text, values } = attentionUpsertStatement(
        attentionInputSchema.parse({
          key: "backup-restored",
          severity: "info",
          source: "backups",
          clearance: "acknowledge",
          occurrenceRef: new Date().toISOString(),
          title: "Restored from backup demo",
        }),
      );
      await fixture.sql.unsafe(text, values);
      advance(300_000);
      expect(await dispatchAttentionNotifications(deps())).toMatchObject({
        sent: 0,
        canceled: 2,
      });
      expect((await rows()).map((row) => row.last_error_code)).toEqual(["restored", "restored"]);

      await fixture.sql`DELETE FROM attention_notification`;
      await fixture.sql`DELETE FROM attention_item`;
      await raiseAttention(disk("warning"), fixture.db);
      await fixture.sql`UPDATE attention_notification SET due_at = due_at - interval '25 hours'`;
      expect(await dispatchAttentionNotifications(deps())).toMatchObject({
        sent: 0,
        canceled: 2,
      });
      expect((await rows()).map((row) => row.last_error_code)).toEqual(["too-old", "too-old"]);
    });

    it("cancels mail without recipients and sends webhook rows with the default sender", async () => {
      defaultWebhookSender.mockReset().mockResolvedValue({ ok: true });
      await raiseAttention(disk("warning"), fixture.db);
      advance(300_000);
      expect(
        await dispatchAttentionNotifications({
          ...deps(),
          sendWebhook: undefined,
          recipients: async () => [],
        }),
      ).toMatchObject({ sent: 1, canceled: 1 });
      expect(defaultWebhookSender).toHaveBeenCalledTimes(1);
      expect(defaultWebhookSender.mock.calls[0]?.[0]).toBe("https://ntfy.example/t");
      expect(await rows()).toEqual([
        expect.objectContaining({
          channel: "email",
          status: "canceled",
          last_error_code: "no_recipients",
        }),
        expect.objectContaining({ channel: "webhook", status: "sent", attempts: 1 }),
      ]);
    });

    it("leaves due rows untouched when the settings cannot be read", async () => {
      await raiseAttention(disk("warning"), fixture.db);
      advance(300_000);
      await dispatchAttentionNotifications({
        ...deps(),
        readSettings: async () => {
          throw new Error("undecryptable");
        },
      });
      expect((await rows()).map((row) => [row.status, row.attempts])).toEqual([
        ["pending", 0],
        ["pending", 0],
      ]);
    });
  });
});
