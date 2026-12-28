import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrivacyNotificationTemplate } from "../db/privacy-schema";
import {
  attentionItem,
  dataSubjectRequest,
  dataSubjectRequestEvent,
  dataSubjectRequestNotification,
  user,
} from "../db/schema";
import { createMigratedPostgresFixture } from "../test/postgres-fixture";
import { MAIL_RECIPIENT_HOURLY_LIMIT } from "../utils/mail-recipient-limit";

const mocks = vi.hoisted(() => {
  const counts = new Map<string, number>();
  return {
    smtp: vi.fn(async (_message: { to: string }) => ({})),
    store: {
      eval: vi.fn(async (_script: string, _keys: number, key: string) => {
        const next = (counts.get(key) ?? 0) + 1;
        counts.set(key, next);
        return next;
      }),
    },
  };
});

const suite = process.env.OPENMAPX_RUN_DATABASE_TESTS === "1" ? describe : describe.skip;
suite("privacy notification dispatcher against PostgreSQL", () => {
  let fixture: Awaited<ReturnType<typeof createMigratedPostgresFixture>>;

  beforeAll(async () => {
    fixture = await createMigratedPostgresFixture();
    // Demotion and suspension must not bypass the last-admin database trigger.
    await fixture.db.insert(user).values({
      id: randomUUID(),
      role: "admin",
      name: "Remaining administrator",
      email: "remaining@example.test",
    });
    vi.doMock("../db", () => ({ db: fixture.db, sql: fixture.sql }));
    vi.doMock("../db/index.js", () => ({ db: fixture.db, sql: fixture.sql }));
    vi.doMock("../redis-control", () => ({ controlRedis: mocks.store }));
    vi.doMock("nodemailer", () => ({ createTransport: () => ({ sendMail: mocks.smtp }) }));
    vi.stubEnv("EMAILLABS_APP_KEY", "");
    vi.stubEnv("LETTERMINT_API_TOKEN", "");
  }, 120_000);

  afterAll(async () => {
    try {
      await fixture?.stop();
    } finally {
      vi.doUnmock("../db");
      vi.doUnmock("../db/index.js");
      vi.doUnmock("../redis");
      vi.doUnmock("nodemailer");
      vi.unstubAllEnvs();
    }
  });

  async function createRows(email: string) {
    const [subject] = await fixture.db
      .insert(user)
      .values({ id: randomUUID(), name: "Data subject", email })
      .returning();
    const [request] = await fixture.db
      .insert(dataSubjectRequest)
      .values({
        kind: "access",
        channel: "email",
        locatorType: "other_reference",
        receivedAt: new Date(),
        dueAt: new Date(Date.now() + 30 * 86_400_000),
        status: "in_progress",
        identityMethod: "manual",
        identityVerifiedAt: new Date(),
      })
      .returning();
    if (!subject || !request) throw new Error("Fixture rows were not created");

    return { request, subject };
  }

  /** The notices about mails of one case, which only their link names. */
  const noticesFor = async (requestId: string) =>
    (await fixture.db.select().from(attentionItem)).filter(
      ({ action }) =>
        (action as { href?: string } | null)?.href === `/admin/privacy?case=${requestId}`,
    );

  it.each(["demoted", "banned", "expired-ban", "active"] as const)(
    "checks admin eligibility at delivery after %s",
    async (change) => {
      const { queuePrivacyMail } = await import("./notification-outbox");
      const { dispatchPrivacyNotifications } = await import("./notifications");
      const { subject, request } = await createRows(change + "@example.test");
      const at = new Date();
      const update = (values: Partial<typeof user.$inferInsert>) =>
        fixture.db.update(user).set(values).where(eq(user.id, subject.id));
      await update({ role: "admin" });
      await queuePrivacyMail(fixture.db, {
        requestId: request.id,
        at,
        template: "admin_deadline",
        recipients: [subject.id],
        dueAt: request.dueAt,
      });
      if (change === "demoted") await update({ role: "user" });
      if (change === "banned") await update({ banned: true });
      if (change === "expired-ban") await update({ banned: true, banExpires: at });
      const send = vi.fn(async () => {});
      await dispatchPrivacyNotifications({ database: fixture.db, send: send as never });
      const eligible = change === "active" || change === "expired-ban";
      expect(send).toHaveBeenCalledTimes(eligible ? 1 : 0);
      const [row] = await fixture.db
        .select()
        .from(dataSubjectRequestNotification)
        .where(eq(dataSubjectRequestNotification.recipientUserId, subject.id));
      expect(row?.status).toBe(eligible ? "sent" : "canceled");
    },
  );

  it("deduplicates each occurrence and rolls back mail with its caller", async () => {
    const { queuePrivacyMail } = await import("./notification-outbox");
    const { request, subject } = await createRows("rollback@example.test");
    const common = { requestId: request.id, at: new Date() };
    const state = {
      ...common,
      template: "waiting_on_requester" as const,
      recipientUserId: subject.id,
      locale: "de",
      version: 3,
    };
    const reminder = {
      ...common,
      template: "admin_deadline" as const,
      recipients: [subject.id],
      dueAt: request.dueAt,
    };
    await expect(
      fixture.db.transaction(async (tx) => {
        expect(await queuePrivacyMail(tx, state)).toBe(1);
        expect(await queuePrivacyMail(tx, state)).toBe(0);
        expect(await queuePrivacyMail(tx, { ...state, version: 5 })).toBe(1);
        expect(await queuePrivacyMail(tx, reminder)).toBe(1);
        expect(await queuePrivacyMail(tx, reminder)).toBe(0);
        expect(
          await queuePrivacyMail(tx, {
            ...reminder,
            dueAt: new Date(request.dueAt.getTime() + 1000),
          }),
        ).toBe(1);
        const rows = await tx
          .select()
          .from(dataSubjectRequestNotification)
          .where(eq(dataSubjectRequestNotification.requestId, request.id));
        expect(rows).toHaveLength(4);
        expect(rows).toContainEqual(
          expect.objectContaining({ locale: "de", occurrenceKey: "version:5", payload: {} }),
        );
        throw new Error("cancel request");
      }),
    ).rejects.toThrow("cancel request");
    expect(
      await fixture.db
        .select()
        .from(dataSubjectRequestNotification)
        .where(eq(dataSubjectRequestNotification.requestId, request.id)),
    ).toHaveLength(0);
  });

  it("still sends a privacy notification after the recipient's auth allowance is spent", async () => {
    const { sendAuthMail } = await import("../utils/email");
    const { dispatchPrivacyNotifications } = await import("./notifications");
    const email = "subject@example.test";
    const { request, subject } = await createRows(email);

    for (let index = 0; index <= MAIL_RECIPIENT_HOURLY_LIMIT; index += 1)
      await sendAuthMail({ to: email, subject: "Reset", text: "synthetic reset code" });
    await vi.waitFor(() => expect(mocks.smtp).toHaveBeenCalledTimes(MAIL_RECIPIENT_HOURLY_LIMIT), {
      timeout: 5000,
    });

    const { queuePrivacyMail } = await import("./notification-outbox");
    await queuePrivacyMail(fixture.db, {
      requestId: request.id,
      recipientUserId: subject.id,
      template: "acknowledgement",
      locale: "en",
      at: new Date(),
    });
    await expect(dispatchPrivacyNotifications({ database: fixture.db })).resolves.toMatchObject({
      sent: 1,
      retried: 0,
    });
    await vi.waitFor(
      () => expect(mocks.smtp).toHaveBeenCalledTimes(MAIL_RECIPIENT_HOURLY_LIMIT + 1),
      { timeout: 5000 },
    );
    expect(mocks.smtp.mock.calls.at(-1)?.[0]).toMatchObject({ to: email });
    const [row] = await fixture.db
      .select({ status: dataSubjectRequestNotification.status })
      .from(dataSubjectRequestNotification)
      .where(eq(dataSubjectRequestNotification.requestId, request.id));
    expect(row?.status).toBe("sent");
  });

  it("sends nothing to the placeholder address of a provider account", async () => {
    const { queuePrivacyMail } = await import("./notification-outbox");
    const { dispatchPrivacyNotifications } = await import("./notifications");
    const { request, subject } = await createRows("1234@osm.invalid");
    await queuePrivacyMail(fixture.db, {
      requestId: request.id,
      recipientUserId: subject.id,
      template: "acknowledgement",
      locale: "en",
      at: new Date(),
    });
    const send = vi.fn(async () => {});
    await dispatchPrivacyNotifications({ database: fixture.db, send: send as never });
    expect(send).not.toHaveBeenCalled();
    const [row] = await fixture.db
      .select()
      .from(dataSubjectRequestNotification)
      .where(eq(dataSubjectRequestNotification.requestId, request.id));
    expect(row).toMatchObject({ status: "canceled", lastErrorCode: "RECIPIENT_UNAVAILABLE" });
  });

  it("repeats a failed mail for a day, then shows administrators its case", async () => {
    const { NOTIFICATION_MAX_ATTEMPTS } = await import("../services/attention-notifications");
    const { queuePrivacyMail } = await import("./notification-outbox");
    const { dispatchPrivacyNotifications } = await import("./notifications");
    const { request, subject } = await createRows("undelivered@example.test");
    const start = new Date();
    await queuePrivacyMail(fixture.db, {
      requestId: request.id,
      recipientUserId: subject.id,
      template: "extension",
      version: 2,
      locale: "en",
      at: start,
    });
    let at = start;
    const attempt = async () => {
      await dispatchPrivacyNotifications({
        database: fixture.db,
        now: () => at,
        send: (async () => {
          throw new Error("connection refused");
        }) as never,
      });
      const [row] = await fixture.db
        .select()
        .from(dataSubjectRequestNotification)
        .where(eq(dataSubjectRequestNotification.requestId, request.id));
      return row;
    };

    for (let sent = 1; sent < NOTIFICATION_MAX_ATTEMPTS; sent += 1) {
      const row = await attempt();
      expect(row).toMatchObject({ status: "retryable", attempts: sent });
      at = row?.nextAttemptAt ?? at;
    }
    expect(at.getTime() - start.getTime()).toBe(86_400_000);
    expect(await noticesFor(request.id)).toEqual([]);

    expect(await attempt()).toMatchObject({ status: "failed", nextAttemptAt: null });
    expect(await noticesFor(request.id)).toEqual([
      expect.objectContaining({
        severity: "warning",
        detail: expect.stringContaining("failed for a day and is not sent again (ERROR)"),
      }),
    ]);
  });

  describe("interrupted, repeated and outdated deliveries", () => {
    type Options = NonNullable<
      Parameters<typeof import("./notifications").dispatchPrivacyNotifications>[0]
    >;
    const LAST_ATTEMPT = 29;
    const afterStale = () => new Date(Date.now() + 16 * 60_000);
    const refuse = vi.fn(async () => {
      throw new Error("connection refused");
    });
    const dispatch = async (options: Options) =>
      (await import("./notifications")).dispatchPrivacyNotifications({
        database: fixture.db,
        ...options,
      });

    beforeEach(async () => {
      refuse.mockClear();
      await fixture.db.delete(dataSubjectRequestNotification);
    });

    async function queued(
      rows: { request: { id: string; dueAt: Date }; subject: { id: string } },
      template: PrivacyNotificationTemplate = "acknowledgement",
      attempts = 0,
    ) {
      await fixture.db.update(user).set({ role: "admin" }).where(eq(user.id, rows.subject.id));
      const [row] = await fixture.db
        .insert(dataSubjectRequestNotification)
        .values({
          requestId: rows.request.id,
          recipientUserId: rows.subject.id,
          template,
          attempts,
          occurrenceKey:
            template === "admin_deadline" ? `deadline:${rows.request.dueAt.toISOString()}` : "",
        })
        .returning();
      if (!row) throw new Error("Notification row was not created");
      return async () => {
        const [stored] = await fixture.db
          .select()
          .from(dataSubjectRequestNotification)
          .where(eq(dataSubjectRequestNotification.id, row.id));
        return stored;
      };
    }

    it("records an accepted mail later instead of sending it again", async () => {
      const read = await queued(await createRows("accepted@example.test"));
      const send = vi.fn(async () => {});
      let lost = false;
      const database = new Proxy(fixture.db, {
        get: (db, key) =>
          key !== "update"
            ? Reflect.get(db, key)
            : (table: typeof dataSubjectRequestNotification) => ({
                set: (values: Partial<typeof dataSubjectRequestNotification.$inferInsert>) => {
                  if (lost || values.status !== "sent") return db.update(table).set(values);
                  lost = true;
                  throw new Error("connection lost");
                },
              }),
      });

      await expect(dispatch({ database, send })).rejects.toThrow("connection lost");
      await dispatch({ send, now: afterStale });

      expect(send).toHaveBeenCalledTimes(1);
      expect(await read()).toMatchObject({ status: "sent", attempts: 1 });
    });

    it.each([
      ["was accepted", async () => {}],
      ["was refused", refuse],
    ])("ignores that an overtaken attempt %s in the end", async (_outcome, end) => {
      const read = await queued(await createRows(`${randomUUID()}@example.test`));

      // The first attempt hangs until its claim is stale. While the second one
      // is being sent, the first one ends.
      const overtaking = Promise.withResolvers<void>();
      const firstEnded = Promise.withResolvers<void>();
      let second: ReturnType<typeof dispatch> | undefined;
      const first = await dispatch({
        send: async () => {
          second = dispatch({
            now: afterStale,
            send: async () => {
              overtaking.resolve();
              await firstEnded.promise;
            },
          });
          await overtaking.promise;
          await end();
        },
      });
      const afterFirst = await read();
      firstEnded.resolve();

      expect(afterFirst).toMatchObject({ status: "sending", attempts: 2, sentAt: null });
      expect(first).toEqual({ sent: 0, retried: 0, failed: 0, canceled: 0 });
      expect(await second).toMatchObject({ sent: 1 });
      expect(await read()).toMatchObject({ status: "sent", attempts: 2 });
    });

    it("gives a mail up only once administrators have a notice about it", async () => {
      const rows = await createRows("unnoticed@example.test");
      const read = await queued(rows, "acknowledgement", LAST_ATTEMPT);
      const database = new Proxy(fixture.db, {
        get: (db, key) => {
          if (key === "$client") throw new Error("connection lost");
          return Reflect.get(db, key);
        },
      });

      expect(await dispatch({ database, send: refuse })).toMatchObject({ failed: 0 });
      expect(await read()).toMatchObject({ status: "sending" });
      expect(await dispatch({ send: refuse, now: afterStale })).toMatchObject({ failed: 1 });

      expect(refuse).toHaveBeenCalledTimes(1);
      expect(await read()).toMatchObject({ status: "failed" });
      expect(await noticesFor(rows.request.id)).toHaveLength(1);
    });

    it("keeps one notice for each mail of a case, whose keys do not name it", async () => {
      const rows = await createRows("notices@example.test");
      const colleague = await createRows("colleague@example.test");
      await queued(rows, "acknowledgement", LAST_ATTEMPT);
      await queued(rows, "extension", LAST_ATTEMPT);
      await queued(rows, "admin_deadline", LAST_ATTEMPT);
      await queued({ ...rows, subject: colleague.subject }, "admin_deadline", LAST_ATTEMPT);

      expect(await dispatch({ send: refuse })).toMatchObject({ failed: 4 });

      const notices = await noticesFor(rows.request.id);
      expect(notices).toHaveLength(3);
      for (const { key } of notices) expect(key).toMatch(/^privacy-mail-failed:[0-9a-f]{64}$/);
    });

    it("removes the notices of deleted cases, also one raised after the deletion", async () => {
      const { runPrivacyDatabaseCleanup } = await import("./cleanup");
      const cleanUp = () =>
        runPrivacyDatabaseCleanup({
          database: fixture.db,
          now: new Date(Date.now() + 3_660 * 86_400_000),
        });
      const closed = await createRows("closed@example.test");
      const open = await createRows("open@example.test");
      await queued(closed, "acknowledgement", LAST_ATTEMPT);
      await queued(open, "acknowledgement", LAST_ATTEMPT);
      const late = await queued(closed, "admin_new_request", LAST_ATTEMPT);
      await fixture.db
        .update(dataSubjectRequest)
        .set({ status: "completed", closedAt: new Date() })
        .where(eq(dataSubjectRequest.id, closed.request.id));

      await dispatch({
        send: async () => {
          // The case goes while its last mail is being sent.
          if ((await late())?.status === "sending") await cleanUp();
          await refuse();
        },
      });
      expect(await noticesFor(closed.request.id)).toHaveLength(1);
      await cleanUp();

      expect(await noticesFor(closed.request.id)).toEqual([]);
      expect(await noticesFor(open.request.id)).toHaveLength(1);
    });

    it.each([
      ["admin_deadline", "the case was closed", { status: "completed" }],
      ["admin_deadline", "the deadline moved", { dueAt: new Date(Date.now() + 60 * 86_400_000) }],
      ["extension", "the case was closed", { status: "refused" }],
      ["waiting_on_requester", "the person answered", { status: "in_progress" }],
      ["completed", "the case was opened again", { status: "in_progress" }],
    ] as const)("drops “%s” without a notice after %s", async (template, _change, values) => {
      const rows = await createRows(`${randomUUID()}@example.test`);
      const read = await queued(rows, template, LAST_ATTEMPT);
      await fixture.db
        .update(dataSubjectRequest)
        .set(values)
        .where(eq(dataSubjectRequest.id, rows.request.id));
      if ("status" in values)
        await fixture.db.insert(dataSubjectRequestEvent).values({
          requestId: rows.request.id,
          eventType: "status_changed",
          actorKind: "admin",
          createdAt: new Date(Date.now() + 1000),
        });

      expect(await dispatch({ send: refuse })).toMatchObject({ canceled: 1, failed: 0 });

      expect(refuse).not.toHaveBeenCalled();
      expect(await read()).toMatchObject({ status: "canceled", lastErrorCode: "OUTDATED" });
      expect(await noticesFor(rows.request.id)).toEqual([]);
    });
  });

  describe("stale sending claims", () => {
    const MIN = 60_000;
    const requestIds: string[] = [];

    afterEach(async () => {
      for (const requestId of requestIds.splice(0))
        await fixture.db
          .delete(dataSubjectRequestNotification)
          .where(eq(dataSubjectRequestNotification.requestId, requestId));
    });

    async function insertClaim(attempts: number, claimedAt: Date) {
      const email = `stale-${randomUUID()}@example.test`;
      const [subject] = await fixture.db
        .insert(user)
        .values({ id: randomUUID(), name: "Data subject", email })
        .returning();
      const [request] = await fixture.db
        .insert(dataSubjectRequest)
        .values({
          kind: "access",
          channel: "email",
          locatorType: "other_reference",
          receivedAt: new Date(),
          dueAt: new Date(Date.now() + 30 * 86_400_000),
          status: "in_progress",
          identityMethod: "manual",
          identityVerifiedAt: new Date(),
        })
        .returning();
      if (!subject || !request) throw new Error("Fixture rows were not created");
      requestIds.push(request.id);
      const [row] = await fixture.db
        .insert(dataSubjectRequestNotification)
        .values({
          requestId: request.id,
          recipientUserId: subject.id,
          template: "acknowledgement",
          channel: "email",
          locale: "en",
          payload: {},
          status: "sending",
          attempts,
          nextAttemptAt: null,
          createdAt: new Date(),
          updatedAt: claimedAt,
        })
        .returning();
      if (!row) throw new Error("Notification row was not created");
      return { request, subject, email, row };
    }

    async function readRow(id: string) {
      const [row] = await fixture.db
        .select()
        .from(dataSubjectRequestNotification)
        .where(eq(dataSubjectRequestNotification.id, id));
      return row;
    }

    it("resends a claim abandoned longer than the stale threshold", async () => {
      const { dispatchPrivacyNotifications } = await import("./notifications");
      const { email, row } = await insertClaim(1, new Date(Date.now() - 16 * MIN));
      const send = vi.fn(async () => undefined);

      const result = await dispatchPrivacyNotifications({
        database: fixture.db,
        send: send as never,
      });

      expect(result).toMatchObject({ sent: 1 });
      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ to: email }));
      const stored = await readRow(row.id);
      expect(stored).toMatchObject({ status: "sent", attempts: 2 });
      expect(stored?.sentAt).not.toBeNull();
    });

    it("leaves a recent claim to its live dispatcher", async () => {
      const { dispatchPrivacyNotifications } = await import("./notifications");
      const claimedAt = new Date(Date.now() - 1 * MIN);
      const { row } = await insertClaim(1, claimedAt);
      const send = vi.fn(async () => undefined);

      await dispatchPrivacyNotifications({ database: fixture.db, send: send as never });

      expect(send).not.toHaveBeenCalled();
      const stored = await readRow(row.id);
      expect(stored).toMatchObject({ status: "sending", attempts: 1 });
      expect(stored?.updatedAt.getTime()).toBe(claimedAt.getTime());
    });

    it("fails an abandoned claim that already used its last attempt", async () => {
      const { NOTIFICATION_MAX_ATTEMPTS } = await import("../services/attention-notifications");
      const { dispatchPrivacyNotifications } = await import("./notifications");
      const { row } = await insertClaim(NOTIFICATION_MAX_ATTEMPTS, new Date(Date.now() - 16 * MIN));
      const send = vi.fn(async () => undefined);

      const result = await dispatchPrivacyNotifications({
        database: fixture.db,
        send: send as never,
      });

      expect(result).toMatchObject({ failed: 1, sent: 0 });
      expect(send).not.toHaveBeenCalled();
      expect(await readRow(row.id)).toMatchObject({
        status: "failed",
        lastErrorCode: "DELIVERY_INTERRUPTED",
        nextAttemptAt: null,
      });
      expect(await noticesFor(row.requestId)).toEqual([
        expect.objectContaining({
          detail: expect.stringContaining("could not confirm the delivery"),
        }),
      ]);
    });

    it("honours a custom threshold", async () => {
      const { NOTIFICATION_MAX_ATTEMPTS } = await import("../services/attention-notifications");
      const { dispatchPrivacyNotifications } = await import("./notifications");
      const { row } = await insertClaim(NOTIFICATION_MAX_ATTEMPTS, new Date(Date.now() - 3 * MIN));
      const send = vi.fn(async () => undefined);

      await dispatchPrivacyNotifications({
        database: fixture.db,
        send: send as never,
        staleSendingMs: 2 * MIN,
      });

      expect(send).not.toHaveBeenCalled();
      expect(await readRow(row.id)).toMatchObject({ status: "failed" });
    });

    it("sends a recovered claim once when two dispatchers race", async () => {
      const { dispatchPrivacyNotifications } = await import("./notifications");
      const { row } = await insertClaim(1, new Date(Date.now() - 16 * MIN));
      const send = vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });

      await Promise.all([
        dispatchPrivacyNotifications({ database: fixture.db, send: send as never }),
        dispatchPrivacyNotifications({ database: fixture.db, send: send as never }),
      ]);

      expect(send).toHaveBeenCalledTimes(1);
      expect(await readRow(row.id)).toMatchObject({ status: "sent", attempts: 2 });
    });

    it("retries a recovered claim that fails again", async () => {
      const { dispatchPrivacyNotifications } = await import("./notifications");
      const { row } = await insertClaim(1, new Date(Date.now() - 16 * MIN));
      const send = vi.fn(async () => {
        throw new Error("boom");
      });

      await dispatchPrivacyNotifications({ database: fixture.db, send: send as never });

      const stored = await readRow(row.id);
      expect(stored).toMatchObject({ status: "retryable", attempts: 2, lastErrorCode: "ERROR" });
      expect(stored?.nextAttemptAt?.getTime()).toBeGreaterThan(Date.now());
    });
  });
});
