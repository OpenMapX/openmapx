import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import Fastify from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  accountAdminGuard,
  adminAuditLog,
  adminJob,
  authPolicyApplication,
  authPolicyState,
  session,
  user,
} from "../db/schema";
import { authRoute } from "../routes/auth";
import { createMigratedPostgresFixture } from "../test/postgres-fixture";

const dbDescribe = process.env.OPENMAPX_RUN_DATABASE_TESTS === "1" ? describe : describe.skip;
dbDescribe("atomic last administrator protection", () => {
  let fixture: Awaited<ReturnType<typeof createMigratedPostgresFixture>>,
    auth: typeof import("../auth")["auth"],
    app: ReturnType<typeof Fastify>,
    anchorId: string;
  let directory = "",
    journal = "";
  beforeAll(async () => {
    fixture = await createMigratedPostgresFixture();
    directory = mkdtempSync(join(tmpdir(), "openmapx-account-guard-"));
    journal = join(directory, "erasure.jsonl");
    const keyFile = join(directory, "journal.key"),
      journalKey = randomBytes(32);
    writeFileSync(keyFile, journalKey.toString("base64url"), { mode: 0o444 });
    (await import("@openmapx/core/erasure-journal")).initializeErasureJournal(journal, journalKey);
    vi.stubEnv("BETTER_AUTH_SECRET", randomBytes(48).toString("base64url"));
    vi.stubEnv("BETTER_AUTH_URL", "http://localhost:3001");
    vi.stubEnv("ERASURE_JOURNAL_KEY_FILE", keyFile);
    vi.stubEnv("ERASURE_JOURNAL_KEY_UID", String(process.getuid?.() ?? 0));
    vi.stubEnv("ERASURE_JOURNAL_PATH", journal);
    vi.doMock("../db", () => ({ db: fixture.db, sql: fixture.sql }));
    vi.doMock("../utils/email", () => ({ sendMail: async () => {}, sendAuthMail: async () => {} }));
    ({ auth } = await import("../auth"));
    app = Fastify();
    await app.register(authRoute, {
      authHandler: auth.handler,
      authUiOrigin: "http://localhost:3000",
    });
    await app.ready();
    const anchor = await auth.api.createUser({
      body: {
        name: "Fixture anchor",
        email: "anchor-admin@example.test",
        password: "fixture-password-1234",
        role: "admin",
      },
    });
    anchorId = anchor.user.id;
  }, 90000);
  afterEach(async () => {
    if (!fixture || !anchorId) return;
    await fixture.db
      .update(user)
      .set({ role: "admin", banned: false })
      .where(eq(user.id, anchorId));
    await fixture.db.update(user).set({ role: "user", banned: false }).where(ne(user.id, anchorId));
  });
  afterAll(async () => {
    await app?.close();
    await fixture?.stop();
    rmSync(directory, { recursive: true, force: true });
    vi.doUnmock("../db");
    vi.doUnmock("../utils/email");
    vi.unstubAllEnvs();
  });
  async function actor(label: string, role: "admin" | "user" = "admin") {
    const created = await auth.api.createUser({
      body: {
        name: "Synthetic account",
        email: `${label}-${randomUUID()}@example.test`,
        password: "fixture-password-1234",
        role,
      },
    });
    await fixture.db.update(user).set({ emailVerified: true }).where(eq(user.id, created.user.id));
    const signin = await auth.api.signInEmail({
      body: { email: created.user.email, password: "fixture-password-1234" },
      returnHeaders: true,
    });
    return {
      id: created.user.id,
      cookie: signin.headers
        .getSetCookie()
        .map((v) => v.split(";")[0])
        .join("; "),
    };
  }
  const headers = (cookie: string) => ({
    host: "localhost:3001",
    origin: "http://localhost:3000",
    cookie,
    "idempotency-key": randomUUID(),
  });
  const active = () =>
    fixture.db
      .select()
      .from(user)
      .where(and(eq(user.role, "admin"), eq(user.banned, false)));

  it("persists a successful creation audit in the same transaction", async () => {
    const rows = await fixture.db
      .select()
      .from(adminAuditLog)
      .where(eq(adminAuditLog.action, "user.create"));
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows[0]?.details)).not.toContain("anchor-admin@example.test");
  });
  it("permits only one of two concurrent full admins to demote themselves", async () => {
    const a = await actor("a"),
      b = await actor("b");
    await fixture.db.update(user).set({ role: "user" }).where(eq(user.id, anchorId));
    const results = await Promise.all(
      [a, b].map((person) =>
        app.inject({
          method: "POST",
          url: "/api/auth/admin/set-role",
          headers: headers(person.cookie),
          payload: { userId: person.id, role: "user" },
        }),
      ),
    );
    expect(results.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(await active()).toHaveLength(1);
  });
  it("rejects last-admin deletion before any journal request or cleanup", async () => {
    const a = await actor("last");
    await fixture.db.update(user).set({ role: "user" }).where(eq(user.id, anchorId));
    const before = existsSync(journal) ? readFileSync(journal, "utf8") : "";
    const result = await app.inject({
      method: "POST",
      url: "/api/auth/delete-user",
      headers: headers(a.cookie),
      payload: { password: "fixture-password-1234" },
    });
    expect((existsSync(journal) ? readFileSync(journal, "utf8") : "").length).toBe(before.length);
    expect(result.statusCode).toBe(409);
    expect(result.json()).toMatchObject({ code: "LAST_ADMIN_REQUIRED" });
    expect(existsSync(journal) ? readFileSync(journal, "utf8") : "").toBe(before);
    expect(await active()).toHaveLength(1);
  });
  it("backs remote guards with a transactional SQL invariant", async () => {
    await expect(
      fixture.db.update(user).set({ role: "user" }).where(eq(user.id, anchorId)),
    ).rejects.toThrow();
    expect(await active()).toHaveLength(1);
  });
  it("refuses a direct SQL ban of the only active administrator", async () => {
    await expect(
      fixture.db.update(user).set({ banned: true }).where(eq(user.id, anchorId)),
    ).rejects.toMatchObject({ cause: { constraint_name: "LAST_ADMIN_REQUIRED" } });
    expect(await active()).toHaveLength(1);
    expect((await fixture.db.select().from(accountAdminGuard))[0]?.activeCount).toBe(1);
  });
  it.each(["privacy_admin", "admin,user", "foreign_admin"])(
    "refuses the account role %s in the database",
    async (role) => {
      await expect(
        fixture.db.insert(user).values({
          id: `role-${randomUUID()}`,
          name: "Synthetic account",
          email: `role-${randomUUID()}@example.test`,
          role,
        }),
      ).rejects.toMatchObject({
        cause: { constraint_name: "user_role_check" },
      });
      expect(await active()).toHaveLength(1);
    },
  );
  it.each(["role", "banned", "emailVerified", "twoFactorEnabled", "email"])(
    "rejects generic admin updates of %s",
    async (field) => {
      const admin = await actor("writer"),
        target = await actor("target", "user");
      const value = field === "role" ? "admin" : field === "email" ? "changed@example.test" : true;
      const response = await app.inject({
        method: "POST",
        url: "/api/auth/admin/update-user",
        headers: headers(admin.cookie),
        payload: { userId: target.id, data: { [field]: value } },
      });
      expect(response.statusCode).toBe(400);
    },
  );
  it.each([
    ["ban", "ban"],
    ["delete", "delete"],
    ["role", "ban"],
    ["delete", "role"],
  ] as const)("serializes concurrent %s/%s authority loss", async (first, second) => {
    const a = await actor("cross-a"),
      b = await actor("cross-b");
    await fixture.db.update(user).set({ role: "user" }).where(eq(user.id, anchorId));
    const run = (who: typeof a, target: string, action: "ban" | "delete" | "role") =>
      app.inject({
        method: "POST",
        url: `/api/auth/admin/${action === "ban" ? "ban-user" : action === "delete" ? "remove-user" : "set-role"}`,
        headers: headers(who.cookie),
        payload: { userId: target, ...(action === "role" ? { role: "user" } : {}) },
      });
    const results = await Promise.all([run(a, b.id, first), run(b, a.id, second)]);
    expect(results.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(await active()).toHaveLength(1);
    expect((await fixture.db.select().from(accountAdminGuard))[0]?.activeCount).toBe(1);
  });
  it("rolls back role, sessions, counter and audit together on audit failure", async () => {
    const admin = await actor("audit-admin"),
      target = await actor("audit-target");
    const before = (await fixture.db.select().from(accountAdminGuard))[0]?.activeCount;
    await fixture.db.execute(
      sql`ALTER TABLE admin_audit_log ADD CONSTRAINT synthetic_role_audit_failure CHECK (action <> 'user.role.change') NOT VALID`,
    );
    try {
      const result = await app.inject({
        method: "POST",
        url: "/api/auth/admin/set-role",
        headers: headers(admin.cookie),
        payload: { userId: target.id, role: "user" },
      });
      expect(result.statusCode).toBe(500);
      expect((await fixture.db.select().from(user).where(eq(user.id, target.id)))[0]?.role).toBe(
        "admin",
      );
      expect(
        await fixture.db.select().from(session).where(eq(session.userId, target.id)),
      ).not.toHaveLength(0);
      expect((await fixture.db.select().from(accountAdminGuard))[0]?.activeCount).toBe(before);
    } finally {
      await fixture.db.execute(
        sql`ALTER TABLE admin_audit_log DROP CONSTRAINT synthetic_role_audit_failure`,
      );
    }
  });
  it("rolls back a ban when actual session revocation fails", async () => {
    const admin = await actor("ban-admin"),
      target = await actor("ban-target", "user");
    await fixture.db.execute(
      sql`CREATE FUNCTION synthetic_deny_session_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic session deletion failure'; END $$`,
    );
    await fixture.db.execute(
      sql`CREATE TRIGGER synthetic_session_failure BEFORE DELETE ON session FOR EACH ROW EXECUTE FUNCTION synthetic_deny_session_delete()`,
    );
    try {
      const result = await app.inject({
        method: "POST",
        url: "/api/auth/admin/ban-user",
        headers: headers(admin.cookie),
        payload: { userId: target.id },
      });
      expect(result.statusCode).toBe(500);
      expect((await fixture.db.select().from(user).where(eq(user.id, target.id)))[0]?.banned).toBe(
        false,
      );
      expect(
        await fixture.db.select().from(session).where(eq(session.userId, target.id)),
      ).not.toHaveLength(0);
      expect(
        await fixture.db
          .select()
          .from(adminAuditLog)
          .where(and(eq(adminAuditLog.action, "user.ban"), eq(adminAuditLog.targetId, target.id))),
      ).toHaveLength(0);
    } finally {
      await fixture.db.execute(sql`DROP TRIGGER synthetic_session_failure ON session`);
      await fixture.db.execute(sql`DROP FUNCTION synthetic_deny_session_delete()`);
    }
  });
  it("keeps admitted erasure requests but never marks completion after database rollback", async () => {
    const admin = await actor("delete-admin"),
      target = await actor("delete-target", "user");
    const key = (await import("@openmapx/core/erasure-journal")).readErasureJournalKeyFile(
        join(directory, "journal.key"),
        process.getuid?.() ?? 0,
      ),
      read = (await import("@openmapx/core/erasure-journal")).readErasureJournal;
    const before = read(journal, key);
    await fixture.db.execute(
      sql`ALTER TABLE admin_audit_log ADD CONSTRAINT synthetic_delete_audit_failure CHECK (action <> 'user.delete') NOT VALID`,
    );
    try {
      const result = await app.inject({
        method: "POST",
        url: "/api/auth/admin/remove-user",
        headers: headers(admin.cookie),
        payload: { userId: target.id },
      });
      expect(result.statusCode).toBe(500);
      expect(await fixture.db.select().from(user).where(eq(user.id, target.id))).toHaveLength(1);
      const after = read(journal, key);
      expect(after.requests).toHaveLength(before.requests.length + 1);
      expect(after.completedReceiptIds.size).toBe(before.completedReceiptIds.size);
    } finally {
      await fixture.db.execute(
        sql`ALTER TABLE admin_audit_log DROP CONSTRAINT synthetic_delete_audit_failure`,
      );
    }
  });
  it("de-links account policy attribution when an admitted ordinary account is erased", async () => {
    const admin = await actor("erase-admin"),
      target = await actor("erase-policy");
    const { loadAuthPolicy, applyAuthPolicy } = await import("./auth-policy"),
      before = await loadAuthPolicy();
    await applyAuthPolicy(
      {
        settings: {
          emailVerificationRequired: true,
          twoFaEnabled: true,
          passwordMinLength: 8,
          sessionDurationHours: 168,
        },
        expectedRevision: before.revision,
        confirmed: true,
        idempotencyKey: "synthetic-erasure-policy-0001",
      },
      target.id,
    );
    const [ownedApplication] = await fixture.db
      .select()
      .from(authPolicyApplication)
      .where(eq(authPolicyApplication.actorUserId, target.id));
    if (!ownedApplication) throw Error("Missing original policy application");
    const { streamOpenMapxRegistrationRecords } = await import("../privacy/openmapx-collectors");
    const records = [];
    for await (const row of streamOpenMapxRegistrationRecords("admin-audit-attribution", {
      userId: target.id,
      cutoffAt: new Date(),
      database: fixture.db,
    }))
      records.push(row);
    expect(records.some((row) => row.data.action === "auth.policy.current-owner")).toBe(true);
    await fixture.db.update(user).set({ role: "user" }).where(eq(user.id, target.id));
    const result = await app.inject({
      method: "POST",
      url: "/api/auth/admin/remove-user",
      headers: headers(admin.cookie),
      payload: { userId: target.id },
    });
    expect(result.statusCode, result.body).toBe(200);
    expect((await fixture.db.select().from(authPolicyState))[0]?.activatedByUserId).toBeNull();
    expect(
      (
        await fixture.db
          .select()
          .from(authPolicyApplication)
          .where(eq(authPolicyApplication.key, ownedApplication.key))
      )[0]?.actorUserId,
    ).toBeNull();
  });
  it("shares one role audit and version check across server API and the legacy privacy route", async () => {
    const admin = await actor("role-admin"),
      target = await actor("role-target", "user");
    const requestHeaders = new Headers(headers(admin.cookie));
    requestHeaders.set("x-openmapx-expected-role", "user");
    await auth.api.setRole({ headers: requestHeaders, body: { userId: target.id, role: "admin" } });
    await expect(
      auth.api.setRole({ headers: requestHeaders, body: { userId: target.id, role: "user" } }),
    ).rejects.toMatchObject({ statusCode: 409, body: { code: "ROLE_VERSION_CONFLICT" } });
    const own = await fixture.db
      .select()
      .from(adminAuditLog)
      .where(
        and(eq(adminAuditLog.targetId, target.id), eq(adminAuditLog.action, "user.role.change")),
      );
    expect(own).toHaveLength(1);
    expect(own[0]?.details).toMatchObject({ previousRole: "user", role: "admin" });
    expect(
      await fixture.db.select().from(session).where(eq(session.userId, target.id)),
    ).toHaveLength(0);
  });
  it("preserves ordinary self-service deletion and commits its completion only after deletion", async () => {
    const target = await actor("self-service", "user"),
      before = (await fixture.db.select().from(accountAdminGuard))[0]?.activeCount;
    const result = await app.inject({
      method: "POST",
      url: "/api/auth/delete-user",
      headers: headers(target.cookie),
      payload: { password: "fixture-password-1234" },
    });
    expect(result.statusCode, result.body).toBe(200);
    expect(await fixture.db.select().from(user).where(eq(user.id, target.id))).toHaveLength(0);
    expect((await fixture.db.select().from(accountAdminGuard))[0]?.activeCount).toBe(before);
  });
  it("protects the last administrator through the installed deletion callback and its stored token", async () => {
    const target = await actor("callback-admin");
    await fixture.db.update(user).set({ role: "user" }).where(eq(user.id, anchorId));
    const token = randomBytes(24).toString("hex");
    await (await auth.$context).internalAdapter.createVerificationValue({
      identifier: `delete-account-${token}`,
      value: target.id,
      expiresAt: new Date(Date.now() + 3600000),
    });
    const before = readFileSync(journal, "utf8");
    const result = await app.inject({
      method: "GET",
      url: `/api/auth/delete-user/callback?token=${token}`,
      headers: headers(target.cookie),
    });
    expect(result.statusCode, result.body).toBe(409);
    expect(readFileSync(journal, "utf8")).toBe(before);
    expect(await active()).toHaveLength(1);
  });
  it("does not publish erasure completion when its owning outer account transaction rolls back", async () => {
    const admin = await actor("outer-admin"),
      target = await actor("outer-target", "user");
    const { readErasureJournal, readErasureJournalKeyFile } = await import(
        "@openmapx/core/erasure-journal"
      ),
      key = readErasureJournalKeyFile(join(directory, "journal.key"), process.getuid?.() ?? 0),
      before = readErasureJournal(journal, key);
    const { withAccountMutation } = await import("./account-mutations");
    await expect(
      withAccountMutation(
        { actorId: admin.id, targetId: target.id, action: "delete", mutationKey: randomUUID() },
        async () => {
          await auth.api.removeUser({
            headers: new Headers(headers(admin.cookie)),
            body: { userId: target.id },
          });
          throw Error("synthetic outer transaction rollback");
        },
      ),
    ).rejects.toThrow("synthetic outer transaction rollback");
    expect(await fixture.db.select().from(user).where(eq(user.id, target.id))).toHaveLength(1);
    const after = readErasureJournal(journal, key);
    expect(after.requests).toHaveLength(before.requests.length + 1);
    expect(after.completedReceiptIds.size).toBe(before.completedReceiptIds.size);
  });
  it("prevents removal of an administrator until their operation settles", async () => {
    const owner = await actor("pending-credential-owner"),
      deleter = await actor("credential-eraser"),
      jobId = randomUUID(),
      operationKey = `opk1_${randomUUID().replaceAll("-", "")}`;
    await fixture.db.insert(adminJob).values({
      id: jobId,
      type: "configuration.apply",
      status: "running",
      createdByUserId: owner.id,
      payload: { operationKey },
      protocol: { immediate: { intentDigest: "0".repeat(64) } },
    });
    const journalBefore = readFileSync(journal, "utf8"),
      response = await app.inject({
        method: "POST",
        url: "/api/auth/admin/remove-user",
        headers: headers(deleter.cookie),
        payload: { userId: owner.id },
      });
    expect(response.statusCode).toBe(409);
    expect(response.json().code).toBe("ADMIN_OPERATION_IN_PROGRESS");
    expect(readFileSync(journal, "utf8")).toBe(journalBefore);
    expect(await fixture.db.select().from(user).where(eq(user.id, owner.id))).toHaveLength(1);
    await fixture.db
      .update(adminJob)
      .set({ status: "failed", finishedAt: new Date() })
      .where(eq(adminJob.id, jobId));
    const settled = await app.inject({
      method: "POST",
      url: "/api/auth/admin/remove-user",
      headers: headers(deleter.cookie),
      payload: { userId: owner.id },
    });
    expect(settled.statusCode).toBe(200);
  }, 30000);
  it("allows deletion and pruning after restore abandons a dispatched child", async () => {
    const { failRestoredJobsSql, RESTORED_JOB_FAILURE_REASON } = await import(
      "@openmapx/core/jobs"
    );
    const { pruneCompletedJobs } = await import("../services/activity-retention");
    const owner = await actor("restored-owner"),
      deleter = await actor("restored-eraser"),
      id = randomUUID(),
      historicalId = randomUUID();
    const protocol = {
      handler: { _dataExecutions: [{ state: "attempted" }] },
      operations: { version: 1, operations: { pending: { terminal: false } } },
      candidate: { phase: "rows_saved" },
    };
    await fixture.db.insert(adminJob).values([
      { id, type: "data.operation.run", status: "running", createdByUserId: owner.id, protocol },
      {
        id: historicalId,
        type: "data.operation.run",
        status: "failed",
        error: "original",
        finishedAt: new Date(),
        protocol,
      },
    ]);
    const connection = await fixture.sql.reserve();
    try {
      await connection.unsafe(failRestoredJobsSql());
    } finally {
      connection.release();
    }
    const read = (jobId: string) =>
      fixture.db.select().from(adminJob).where(eq(adminJob.id, jobId));
    expect(await read(historicalId)).toMatchObject([{ error: "original", protocol }]);
    expect(await read(id)).toMatchObject([
      {
        status: "failed",
        error: RESTORED_JOB_FAILURE_REASON,
        finishedAt: expect.any(Date),
      },
    ]);
    const removed = await app.inject({
      method: "POST",
      url: "/api/auth/admin/remove-user",
      headers: headers(deleter.cookie),
      payload: { userId: owner.id },
    });
    expect(removed.statusCode, removed.body).toBe(200);
    expect(await read(id)).toMatchObject([{ createdByUserId: null }]);
    await fixture.db
      .update(adminJob)
      .set({ finishedAt: new Date(0) })
      .where(eq(adminJob.id, id));
    await pruneCompletedJobs(90);
    expect(await read(id)).toEqual([]);
  }, 30000);
  it("erases the creator from all retained request shapes without breaking another actor's retries", async () => {
    const owner = await actor("job-owner"),
      other = await actor("job-retry");
    const { jobRunner } = await import("../services/job-runner");
    const { retainMaintenanceJob, lookupMaintenanceJob } = await import(
      "../services/retained-maintenance-job"
    );
    const { extensionSettingsReloadPayload, findExtensionSettingsReload } = await import(
      "../services/extension-settings-request"
    );
    // Exercise the runner's shared admission and retry path without performing a host change.
    const runner = jobRunner as unknown as {
      immediate(
        options: {
          type: "configuration.apply";
          actorId: string | null;
          operationKey: string;
          intent: unknown;
        },
        run: (ctx: {
          jobId: string;
        }) => Promise<{ value: string; result: Record<string, unknown> }>,
        restore: (result: unknown, jobId: string) => string,
      ): Promise<string>;
    };
    const key = randomUUID(),
      digest = "a".repeat(64),
      payload = { backupId: "fixture" };
    const operationKey = `opk1_${randomUUID().replaceAll("-", "")}`;
    const run = vi.fn(async ({ jobId }: { jobId: string }) => ({ value: jobId, result: {} }));
    const immediate = (actorId: string | null) =>
      runner.immediate(
        { type: "configuration.apply", actorId, operationKey, intent: {} },
        run,
        (_, jobId) => jobId,
      );
    jobRunner.stopPumping();
    const finish = async (actorId: string) => {
      const result = await immediate(actorId);
      const copy = await retainMaintenanceJob("backup.copy.run", payload, actorId, key);
      const reload = await fixture.db.transaction((tx) =>
        jobRunner.enqueue(
          "integration.reload",
          extensionSettingsReloadPayload(key, digest),
          actorId,
          tx,
        ),
      );
      await fixture.db
        .update(adminJob)
        .set({ status: "succeeded", finishedAt: new Date() })
        .where(inArray(adminJob.id, [copy, reload]));
      const jobs = await fixture.db
        .select()
        .from(adminJob)
        .where(eq(adminJob.createdByUserId, actorId));
      expect(jobs).toHaveLength(3);
      expect(jobs.every((job) => job.status === "succeeded")).toBe(true);
      return { result, copy, reload, ids: jobs.map((job) => job.id) };
    };
    const erased = await finish(owner.id);
    const retained = await finish(other.id);
    const removed = await app.inject({
      method: "POST",
      url: "/api/auth/admin/remove-user",
      headers: headers(other.cookie),
      payload: { userId: owner.id },
    });
    expect(removed.statusCode, removed.body).toBe(200);
    const rows = await fixture.db.select().from(adminJob).where(inArray(adminJob.id, erased.ids));
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.createdByUserId).toBeNull();
      expect(JSON.stringify(row)).not.toContain(owner.id);
    }
    expect(await immediate(other.id)).toEqual(retained.result);
    const internal = await immediate(null);
    expect([erased.result, retained.result]).not.toContain(internal);
    expect(await immediate(null)).toBe(internal);
    expect(run).toHaveBeenCalledTimes(3);
    expect(await lookupMaintenanceJob("backup.copy.run", payload, other.id, key)).toBe(
      retained.copy,
    );
    expect(await retainMaintenanceJob("backup.copy.run", payload, other.id, key)).toBe(
      retained.copy,
    );
    expect(await findExtensionSettingsReload(other.id, key, digest)).toBe(retained.reload);
  }, 30000);
});
