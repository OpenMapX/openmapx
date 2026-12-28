import type postgres from "postgres";
import { afterEach, describe, expect, it, vi } from "vitest";

const { resolveSetting, mailConfigured, sendMail, registerPeriodicTask, resolveAttention } =
  vi.hoisted(() => ({
    resolveSetting: vi.fn(),
    mailConfigured: vi.fn(),
    sendMail: vi.fn(),
    registerPeriodicTask: vi.fn(),
    resolveAttention: vi.fn(),
  }));
vi.mock("../settings", () => ({ resolveSetting }));
vi.mock("../../utils/email", () => ({ mailConfigured, sendMail }));
vi.mock("../scheduler", () => ({ registerPeriodicTask, periodicTaskDeadlineMs: vi.fn() }));
vi.mock("../attention", () => ({ raiseAttention: vi.fn(), resolveAttention }));

import { appLogger } from "../app-logger";
import { raiseAttention } from "../attention";
import {
  type CancelReason,
  type ClaimedNotification,
  cancelReason,
  channelsFor,
  channelsOff,
  dispatchAttentionNotifications,
  enqueueNotifications,
  failedDelivery,
  NOTIFICATION_DELAY_MS,
  NOTIFICATION_MAX_AGE_MS,
  NOTIFICATION_RATE_WINDOW_MS,
  NOTIFICATION_RETRY_DELAYS_MS,
  NOTIFICATION_STALE_SENDING_MS,
  type NotificationSettings,
  notificationEmail,
  notificationOccurrence,
  notificationTitle,
  planNotificationBatch,
  readNotificationSettings,
  registerAttentionNotifications,
} from "../attention-notifications";
import { periodicTaskDeadlineMs } from "../scheduler";

afterEach(() => vi.resetAllMocks());

const NOW = new Date("2026-11-25T10:05:00.000Z");
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000);
const settings: NotificationSettings = {
  severity: "warning",
  email: true,
  webhookUrl: "https://ntfy.example/t",
  mailConfigured: true,
};
const row = { severity: "warning", channel: "email", dueAt: NOW, createdAt: minutesAgo(5) };
const live = { severity: "warning", acknowledgedAt: null };
const base = {
  row,
  item: live,
  settings,
  lastSent: null,
  higherRow: false,
  newestRestoreAt: null,
  now: NOW,
};

describe("cancelReason", () => {
  it.each<[Record<string, unknown>, CancelReason]>([
    [{ item: null }, "item-gone"],
    [{ item: { ...live, acknowledgedAt: "2026-11-25T10:01:00.000Z" } }, "acknowledged"],
    [{ item: { ...live, severity: "info" } }, "downgraded"],
    [{ settings: { ...settings, severity: "critical" } }, "below-setting"],
    [{ settings: { ...settings, severity: "off" } }, "below-setting"],
    [{ settings: { ...settings, email: false } }, "channel-off"],
    [{ settings: { ...settings, mailConfigured: false } }, "channel-off"],
    [{ lastSent: { severity: "warning", sentAt: hoursAgo(23) } }, "rate-limited"],
    [{ lastSent: { severity: "critical", sentAt: hoursAgo(1) } }, "rate-limited"],
    [{ row: { ...row, dueAt: hoursAgo(25) } }, "too-old"],
    [{ newestRestoreAt: minutesAgo(1) }, "restored"],
    [{ higherRow: true }, "superseded"],
    [
      { settings: { ...settings, webhookUrl: null }, row: { ...row, channel: "webhook" } },
      "channel-off",
    ],
  ])("cancels %o as %s", (over, reason) => {
    expect(cancelReason({ ...base, ...over } as Parameters<typeof cancelReason>[0])).toBe(reason);
  });

  it("checks the reasons in order", () => {
    expect(
      cancelReason({
        ...base,
        row: { ...row, dueAt: hoursAgo(25) },
        item: null,
        newestRestoreAt: NOW,
      }),
    ).toBe("too-old");
    expect(cancelReason({ ...base, item: null, newestRestoreAt: NOW })).toBe("restored");
    expect(cancelReason({ ...base, item: { ...live, acknowledgedAt: "x" }, higherRow: true })).toBe(
      "acknowledged",
    );
    expect(
      cancelReason({
        ...base,
        higherRow: true,
        settings: { ...settings, severity: "off" },
      }),
    ).toBe("superseded");
  });

  it("sends an escalation although the warning was sent an hour ago, and sends again after 24 hours", () => {
    expect(
      cancelReason({
        ...base,
        row: { ...row, severity: "critical" },
        item: { ...live, severity: "critical" },
        lastSent: { severity: "warning", sentAt: hoursAgo(1) },
      }),
    ).toBeNull();
    expect(
      cancelReason({ ...base, lastSent: { severity: "warning", sentAt: hoursAgo(25) } }),
    ).toBeNull();
    expect(cancelReason(base)).toBeNull();
    expect(
      cancelReason({
        ...base,
        row: { ...row, severity: "critical" },
        item: { ...live, severity: "critical" },
        settings: { ...settings, severity: "critical" },
      }),
    ).toBeNull();
  });

  it("keeps a row created after the newest restore and a row due exactly a day ago", () => {
    expect(cancelReason({ ...base, newestRestoreAt: minutesAgo(10) })).toBeNull();
    expect(
      cancelReason({
        ...base,
        row: { ...row, dueAt: new Date(NOW.getTime() - NOTIFICATION_MAX_AGE_MS) },
      }),
    ).toBeNull();
  });
});

const claimed = (over: Partial<ClaimedNotification> = {}): ClaimedNotification => ({
  id: "0193b0c7-0000-7000-8000-000000000001",
  attentionKey: "storage-low:data",
  occurrence: "2026-11-25T10:00:00.000Z|warning",
  channel: "email",
  severity: "warning",
  attempts: 1,
  dueAt: NOW,
  createdAt: minutesAgo(5),
  ...over,
});
const storedItem = (over: Record<string, unknown> = {}) => ({
  key: "storage-low:data",
  severity: "warning",
  title: "Disk space low (data)",
  acknowledgedAt: null,
  raisedAt: minutesAgo(5),
  ...over,
});

describe("planNotificationBatch", () => {
  const plan = (input: Partial<Parameters<typeof planNotificationBatch>[0]>) =>
    planNotificationBatch({
      claimed: [],
      items: new Map(),
      unsentRows: [],
      lastSent: new Map(),
      newestRestoreAt: null,
      settings,
      now: NOW,
      ...input,
    });

  it("discards a cleared occurrence when the same key was raised again", () => {
    const old = claimed();
    const item = storedItem({ raisedAt: minutesAgo(1), severity: "critical" });
    const items = new Map([[item.key, item]]);
    expect(plan({ claimed: [old], items })).toEqual({
      send: [],
      postpone: [],
      cancel: [{ row: old, reason: "item-gone" }],
    });
    const current = claimed({
      id: "new",
      occurrence: notificationOccurrence({
        raisedAt: item.raisedAt.toISOString(),
        severity: "warning",
      }),
    });
    expect(
      plan({ claimed: [current], items, unsentRows: [{ ...old, severity: "critical" }] }).send,
    ).toEqual([current]);
  });

  it("sends the higher severity first when both rows of a key are due", () => {
    const warning = claimed();
    const critical = claimed({
      id: "c",
      severity: "critical",
      occurrence: "2026-11-25T10:00:00.000Z|critical",
    });
    const result = plan({
      claimed: [warning, critical],
      items: new Map([["storage-low:data", storedItem({ severity: "critical" })]]),
    });
    expect(result.send).toEqual([critical]);
    expect(result.postpone).toEqual([{ row: warning, reason: "superseded", dueAt: NOW }]);
  });

  it("lets a lower row through when the higher one is canceled", () => {
    const warning = claimed();
    const critical = claimed({ id: "c", severity: "critical" });
    const result = plan({
      claimed: [warning, critical],
      items: new Map([["storage-low:data", storedItem()]]),
    });
    expect(result.send).toEqual([warning]);
    expect(result.cancel).toEqual([{ row: critical, reason: "downgraded" }]);
  });

  it("lets a due row wait for a pending row of a higher severity, not for one of the same", () => {
    const dueAt = new Date(NOW.getTime() + 120_000);
    const items = new Map([["storage-low:data", storedItem({ severity: "critical" })]]);
    expect(
      plan({
        claimed: [claimed()],
        items,
        unsentRows: [
          {
            id: "p",
            occurrence: claimed().occurrence,
            attentionKey: "storage-low:data",
            severity: "critical",
            dueAt,
          },
        ],
      }).postpone,
    ).toEqual([{ row: claimed(), reason: "superseded", dueAt }]);
    expect(
      plan({
        claimed: [claimed()],
        items,
        unsentRows: [
          {
            id: "p",
            occurrence: claimed().occurrence,
            attentionKey: "storage-low:data",
            severity: "warning",
            dueAt,
          },
        ],
      }).send,
    ).toEqual([claimed()]);
  });

  it("cancels a lower row once the higher one could not be delivered, unless the item dropped back", () => {
    const warning = claimed();
    const failed = {
      id: "f",
      occurrence: warning.occurrence,
      attentionKey: warning.attentionKey,
      severity: "critical",
      dueAt: null,
    };
    const planned = (severity: string, unsentRows: Array<typeof failed | ClaimedNotification>) =>
      plan({
        claimed: [warning],
        items: new Map([["storage-low:data", storedItem({ severity })]]),
        unsentRows,
      });
    expect(planned("critical", [failed]).cancel).toEqual([{ row: warning, reason: "superseded" }]);
    expect(planned("warning", [failed]).send).toEqual([warning]);
    const again = claimed({ id: "again", severity: "critical" });
    expect(planned("critical", [failed, again]).postpone).toEqual([
      { row: warning, reason: "superseded", dueAt: NOW },
    ]);
  });

  it("sends at the item's current severity after an escalation dropped back inside the delay", () => {
    const warning = claimed();
    const result = plan({
      claimed: [warning],
      items: new Map([["storage-low:data", storedItem({ severity: "warning" })]]),
      unsentRows: [
        {
          id: "p",
          occurrence: claimed().occurrence,
          attentionKey: "storage-low:data",
          severity: "critical",
          dueAt: NOW,
        },
      ],
    });
    expect(result.send).toEqual([warning]);
    expect(result.cancel).toEqual([]);
  });

  it("sends a key once per batch and applies the stored rate limit per key", () => {
    const first = claimed({ id: "a", occurrence: "2026-11-25T10:00:00.000Z|warning" });
    const second = claimed({
      id: "b",
      occurrence: "2026-11-25T10:00:00.000Z|warning|2026-11-25T10:01:00.000Z",
      dueAt: minutesAgo(1),
    });
    const other = claimed({ id: "o", attentionKey: "storage-low:docker" });
    const result = plan({
      claimed: [first, second, other],
      items: new Map([
        ["storage-low:data", storedItem()],
        ["storage-low:docker", storedItem({ key: "storage-low:docker" })],
      ]),
      lastSent: new Map([
        [
          "storage-low:docker",
          { severity: "warning", sentAt: hoursAgo(2), occurrence: other.occurrence },
        ],
      ]),
    });
    expect(result.send).toEqual([second]);
    expect(result.postpone).toEqual([]);
    expect(result.cancel).toEqual([
      { row: first, reason: "rate-limited" },
      { row: other, reason: "rate-limited" },
    ]);
  });

  it("keeps a problem that came back until the day after the earlier message ends", () => {
    const row = claimed();
    const result = plan({
      claimed: [row],
      items: new Map([["storage-low:data", storedItem()]]),
      lastSent: new Map([
        [
          "storage-low:data",
          {
            severity: "critical",
            sentAt: hoursAgo(2),
            occurrence: `${hoursAgo(3).toISOString()}|critical`,
          },
        ],
      ]),
    });
    expect(result).toEqual({
      send: [],
      postpone: [{ row, reason: "rate-limited", dueAt: new Date(NOW.getTime() + 22 * 3_600_000) }],
      cancel: [],
    });
  });

  it("cancels rows restored from a backup and rows of acknowledged items", () => {
    const result = plan({
      claimed: [claimed(), claimed({ id: "k", attentionKey: "job-failed:x" })],
      items: new Map([
        ["storage-low:data", storedItem()],
        ["job-failed:x", storedItem({ key: "job-failed:x", acknowledgedAt: minutesAgo(1) })],
      ]),
      newestRestoreAt: minutesAgo(10),
    });
    expect(result.cancel).toEqual([
      { row: claimed({ id: "k", attentionKey: "job-failed:x" }), reason: "acknowledged" },
    ]);
    expect(plan({ claimed: [claimed()], newestRestoreAt: minutesAgo(1) }).cancel).toEqual([
      { row: claimed(), reason: "restored" },
    ]);
  });
});

describe("channelsOff", () => {
  it.each<[Partial<NotificationSettings>, string[]]>([
    [{}, []],
    [{ email: false }, ["email"]],
    [{ mailConfigured: false }, ["email"]],
    [{ webhookUrl: null }, ["webhook"]],
    [{ email: false, webhookUrl: null }, ["email", "webhook"]],
    [{ severity: "off" }, ["email", "webhook"]],
    [{ severity: "critical" }, []],
  ])("turns off %o: %o", (over, off) => {
    expect(channelsOff({ ...settings, ...over })).toEqual(off);
  });
});

describe("failedDelivery", () => {
  it("retries at growing intervals, then every hour until a day has passed", () => {
    expect(NOTIFICATION_RETRY_DELAYS_MS.reduce((sum, delay) => sum + delay)).toBe(86_400_000);
    expect(NOTIFICATION_STALE_SENDING_MS).toBe(300_000);
    expect(NOTIFICATION_MAX_AGE_MS).toBe(86_400_000);
    expect([1, 2, 3, 4, 5, 6, 7, 8, 29].map((attempts) => failedDelivery(attempts, NOW))).toEqual(
      [1, 2, 4, 8, 15, 30, 60, 60, 60].map((minutes) => ({
        status: "retryable",
        dueAt: new Date(NOW.getTime() + minutes * 60_000),
      })),
    );
    expect(failedDelivery(30, NOW)).toEqual({ status: "failed" });
    expect(failedDelivery(31, NOW)).toEqual({ status: "failed" });
  });
});

describe("notificationEmail", () => {
  it("writes one line per item and the link to the administration", () => {
    const mail = notificationEmail(
      [
        { severity: "critical", title: "Service valhalla is unhealthy" },
        { severity: "warning", title: "Disk space low (data)" },
      ],
      "maps.example.org",
    );
    expect(mail.subject).toBe("[OpenMapX] 2 problems need attention");
    expect(mail.text.split("\n")).toEqual([
      "Critical: Service valhalla is unhealthy",
      "Warning: Disk space low (data)",
      "",
      "Details: https://maps.example.org/admin",
    ]);
    expect(notificationEmail([{ severity: "warning", title: "x" }], "m.example").subject).toBe(
      "[OpenMapX] 1 problem needs attention",
    );
  });

  it("leaves out the link without a domain and translates the frame", () => {
    expect(notificationEmail([{ severity: "warning", title: "x" }], undefined).text).toBe(
      "Warning: x",
    );
    const german = notificationEmail([{ severity: "critical", title: "x" }], "m.example", "de");
    expect(german.subject).toBe("[OpenMapX] 1 Problem erfordert Aufmerksamkeit");
    expect(german.text).toContain("Kritisch: x");
  });
});

describe("dispatchAttentionNotifications", () => {
  it("leaves every row untouched when the settings cannot be read", async () => {
    const database = new Proxy(
      {},
      {
        get() {
          throw new Error("the database was used");
        },
      },
    );
    await expect(
      dispatchAttentionNotifications({
        database: database as never,
        readSettings: async () => {
          throw new Error("undecryptable");
        },
      }),
    ).resolves.toEqual({ sent: 0, retried: 0, failed: 0, canceled: 0 });
    expect(sendMail).not.toHaveBeenCalled();
  });

  it("continues dispatch when raising stale delivery failures throws or rejects", async () => {
    const log = vi.spyOn(appLogger, "add");
    const limit = vi.fn(async () => []);
    const database = {
      update: () => ({
        set: () => ({
          where: () => ({
            returning: async () => [
              { channel: "email", status: "failed" },
              { channel: "webhook", status: "failed" },
            ],
          }),
        }),
      }),
      select: () => ({
        from: () => ({
          where: () => Object.assign(Promise.resolve([]), { orderBy: () => ({ limit }) }),
        }),
      }),
    };
    vi.mocked(raiseAttention)
      .mockImplementationOnce(() => {
        throw new Error("unavailable");
      })
      .mockRejectedValueOnce(new Error("unavailable"));
    try {
      const counts = await dispatchAttentionNotifications({
        database: database as never,
        readSettings: async () => settings,
      });
      expect(counts.failed).toBe(2);
      expect(limit).toHaveBeenCalledTimes(2);
      for (const channel of ["email", "webhook"]) {
        expect(log).toHaveBeenCalledWith(
          expect.objectContaining({
            level: "warn",
            message: expect.stringContaining(`notification-delivery-failing:${channel}`),
          }),
        );
      }
    } finally {
      log.mockRestore();
    }
  });

  it.each([
    { deadlineMs: 300_000, mails: 1, counts: { sent: 1, retried: 1 } },
    { deadlineMs: 180_000, mails: 1, counts: { sent: 1, retried: 1 } },
    // The first administrator got the mail and must not get it again.
    { deadlineMs: 300_000, mails: 2, counts: { sent: 2, retried: 0 } },
  ])(
    "delivers the webhook while mail $mails stalls and settles a minute before the $deadlineMs ms deadline",
    async ({ deadlineMs, mails, counts }) => {
      vi.useFakeTimers();
      vi.mocked(periodicTaskDeadlineMs).mockReturnValue(deadlineMs);
      try {
        const deliveries = [claimed(), claimed({ id: "web", channel: "webhook" })];
        const writes: Record<string, unknown>[] = [];
        const database = {
          select: (fields: Record<string, unknown>) => ({
            from: () => ({
              where: () =>
                Object.assign(Promise.resolve(fields.title ? [storedItem()] : []), {
                  orderBy: () => ({ limit: async () => [{ id: "due" }] }),
                }),
            }),
          }),
          update: () => ({
            set: (values: Record<string, unknown>) => ({
              where: () =>
                Object.assign(Promise.resolve([]), {
                  returning: async () => {
                    if (typeof values.status !== "string") return [];
                    if (values.status === "sending") return [deliveries.shift()];
                    writes.push(values);
                    return [{ id: "settled" }];
                  },
                }),
            }),
          }),
        };
        const sendWebhook = vi.fn(async () => ({ ok: true as const }));
        const sendEmail = vi.fn(() => new Promise<void>(() => {}));
        if (mails === 2) sendEmail.mockResolvedValueOnce(undefined);
        const run = dispatchAttentionNotifications({
          database: database as never,
          readSettings: async () => settings,
          now: () => NOW,
          recipients: async () => [
            { userId: "a", email: "a@example.net" },
            { userId: "b", email: "b@example.net" },
          ],
          sendWebhook,
          sendEmail,
        });
        await vi.advanceTimersByTimeAsync(1);
        expect(sendEmail).toHaveBeenCalledTimes(mails);
        expect(sendWebhook).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(deadlineMs - 60_002);
        expect(writes).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(writes).toHaveLength(2);
        expect(await run).toMatchObject(counts);
        expect(sendEmail).toHaveBeenCalledTimes(mails);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("does nothing once its signal is aborted", async () => {
    const database = new Proxy(
      {},
      {
        get() {
          throw new Error("the database was used");
        },
      },
    );
    const readSettings = vi.fn(async () => settings);
    await expect(
      dispatchAttentionNotifications({
        database: database as never,
        readSettings,
        signal: AbortSignal.abort(),
      }),
    ).resolves.toEqual({ sent: 0, retried: 0, failed: 0, canceled: 0 });
    expect(readSettings).not.toHaveBeenCalled();
  });

  it.each<[Partial<NotificationSettings>, string[]]>([
    [{ email: false }, ["notification-delivery-failing:email"]],
    [{ mailConfigured: false }, ["notification-delivery-failing:email"]],
    [{ webhookUrl: null }, ["notification-delivery-failing:webhook"]],
    [
      { severity: "off" },
      ["notification-delivery-failing:email", "notification-delivery-failing:webhook"],
    ],
    [{}, []],
  ])("resolves the delivery failure of each channel %o turns off", async (over, resolved) => {
    resolveAttention.mockResolvedValue(undefined);
    // Every query of the run finds nothing to deliver.
    const query: object = new Proxy(() => query, {
      get: (_target, property) =>
        property === "then" ? (resolve: (rows: unknown[]) => void) => resolve([]) : () => query,
    });
    await dispatchAttentionNotifications({
      database: query as never,
      readSettings: async () => ({ ...settings, ...over }),
      now: () => NOW,
    });
    expect(resolveAttention.mock.calls.map(([key]) => key)).toEqual(resolved);
  });

  it("registers the dispatcher every 30 seconds and passes the run's signal", async () => {
    registerAttentionNotifications();
    expect(registerPeriodicTask).toHaveBeenCalledExactlyOnceWith({
      name: "attention-notifications",
      intervalMs: 30_000,
      run: expect.any(Function),
    });
    resolveSetting.mockResolvedValue("off");
    mailConfigured.mockResolvedValue(false);
    const [task] = registerPeriodicTask.mock.calls[0] ?? [];
    await task.run({ signal: AbortSignal.abort() });
    expect(resolveSetting).not.toHaveBeenCalled();
  });
});

describe("attention notifications", () => {
  it("chooses both channels without settings, except a failing channel's own alert", () => {
    expect(channelsFor("storage-low:data")).toEqual(["email", "webhook"]);
    expect(channelsFor("notification-delivery-failing:email")).toEqual(["webhook"]);
    expect(channelsFor("notification-delivery-failing:webhook")).toEqual(["email"]);
    expect(channelsFor("notification-delivery-failing:unknown")).toEqual(["email", "webhook"]);
    expect(resolveSetting).not.toHaveBeenCalled();
  });

  it("identifies occurrences by the stored raise time and severity, and escalations by their time", () => {
    expect(
      notificationOccurrence({ raisedAt: "2026-11-25T10:00:00.123Z", severity: "warning" }),
    ).toBe("2026-11-25T10:00:00.123Z|warning");
    expect(
      notificationOccurrence({
        raisedAt: "2026-11-25T10:00:00.123Z",
        severity: "critical",
        escalatedAt: "2026-11-27T08:30:00.000Z",
      }),
    ).toBe("2026-11-25T10:00:00.123Z|critical|2026-11-27T08:30:00.000Z");
    expect(NOTIFICATION_DELAY_MS).toBe(300_000);
    expect(NOTIFICATION_RATE_WINDOW_MS).toBe(86_400_000);
  });

  it("binds notification values and uses a five minute delay", async () => {
    const unsafe = vi.fn().mockResolvedValue([]);
    const sql = { unsafe } as unknown as Pick<postgres.Sql, "unsafe">;
    const now = new Date("2026-11-25T10:00:00Z");
    await enqueueNotifications(
      sql,
      { key: "storage-low:data", severity: "warning", raisedAt: now.toISOString() },
      ["email", "webhook"],
      now,
    );
    expect(unsafe).toHaveBeenCalledTimes(2);
    for (const [statement, values] of unsafe.mock.calls) {
      expect(statement).toMatch(/ON CONFLICT \(attention_key, occurrence, channel\) DO UPDATE/i);
      expect(statement).toMatch(/WHERE attention_notification.status = 'canceled'/);
      expect(statement).toContain("created_at = EXCLUDED.created_at");
      expect(statement).not.toContain("storage-low:data");
      expect(values).toEqual(
        expect.arrayContaining([
          "storage-low:data",
          `${now.toISOString()}|warning`,
          "warning",
          "2026-11-25T10:05:00.000Z",
          now.toISOString(),
        ]),
      );
    }
    expect(resolveSetting).not.toHaveBeenCalled();
  });

  it("shows titles without links or personal data", () => {
    expect(
      notificationTitle(
        "Extension demo says visit https://evil.example/x, mail erika@example.net",
        { domain: null },
      ),
    ).toBe("Extension demo says visit [link removed] mail [link removed]");
  });

  it("removes links and scrubs credentials and personal data from every title", () => {
    expect(
      notificationTitle(
        "Disk token=abc password=topsecret for erika@localhost at 192.0.2.1:443",
        {},
      ),
    ).toBe("Disk token=[redacted] password=[redacted] for <email> at <ip>:443");
    expect(notificationTitle("See https://evil.example/x and www.evil.example", {})).not.toContain(
      "evil.example",
    );
    expect(
      notificationTitle("Read /Users/erika/openmapx/state at maps.example.org", {
        instanceDir: "/Users/erika/openmapx",
        domain: "maps.example.org",
      }),
    ).not.toContain("erika");
  });

  it("reads delivery settings only when requested, normalizing an empty webhook", async () => {
    resolveSetting.mockImplementation(
      async (key: string) =>
        ({
          "operations.notifySeverity": "critical",
          "operations.notifyEmail": false,
          "operations.notifyWebhookUrl": "",
        })[key],
    );
    mailConfigured.mockResolvedValue(true);
    expect(await readNotificationSettings()).toEqual({
      severity: "critical",
      email: false,
      webhookUrl: null,
      mailConfigured: true,
    });
    resolveSetting
      .mockResolvedValueOnce("off")
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce("https://ntfy.example/topic");
    expect(await readNotificationSettings()).toMatchObject({
      severity: "off",
      email: true,
      webhookUrl: "https://ntfy.example/topic",
    });
  });

  it("propagates an unreadable webhook setting so delivery can leave due rows untouched", async () => {
    resolveSetting.mockRejectedValue(new Error("unreadable setting"));
    mailConfigured.mockResolvedValue(false);
    await expect(readNotificationSettings()).rejects.toThrow("unreadable setting");
  });
});
