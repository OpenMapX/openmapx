import { randomUUID } from "node:crypto";
import { itemAt } from "@openmapx/core/item-at";
import {
  isValidRequestTransition,
  REQUEST_STATUSES,
  type RequestStatus,
} from "@openmapx/core/privacy";
import { eq } from "drizzle-orm";
import Fastify from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AdminActionReauthentication } from "../account/admin-reauthentication";
import {
  adminActionReauthentication,
  attentionItem,
  dataSubjectRequest,
  dataSubjectRequestEvent,
  dataSubjectRequestTask,
  session,
  sessionAuthAssurance,
  user,
} from "../db/schema";
import { createMigratedPostgresFixture } from "../test/postgres-fixture";

const authFixture = vi.hoisted(() => ({ sessionId: "admin-session" }));
vi.mock("../auth.js", () => ({
  auth: {
    api: {
      getSession: async () => ({
        user: { id: "synthetic-admin", role: "admin", twoFactorEnabled: false },
        session: { id: authFixture.sessionId },
      }),
    },
  },
}));

const { privacyAdminRoute } = await import("../routes/privacy-admin");
const { PrivacyRequestService } = await import("./request-service");

const ACTOR = "synthetic-admin";
const DECISIONS = ["in_progress", "waiting_on_requester", "completed", "refused"] as const;

const suite = process.env.OPENMAPX_RUN_DATABASE_TESTS === "1" ? describe : describe.skip;
suite("privacy case administration on PostgreSQL", () => {
  let fixture: Awaited<ReturnType<typeof createMigratedPostgresFixture>>;
  const now = new Date("2026-02-15T12:00:00Z");
  const service = () => new PrivacyRequestService({ database: fixture.db, now: () => now });

  async function adminSession(id: string, authenticatedAt: Date) {
    await fixture.db.insert(session).values({
      id,
      userId: ACTOR,
      token: randomUUID(),
      expiresAt: new Date(Date.now() + 3_600_000),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await fixture.db.insert(sessionAuthAssurance).values({
      sessionId: id,
      userId: ACTOR,
      method: "password",
      authenticatedAt,
      createdAt: authenticatedAt,
    });
  }

  beforeAll(async () => {
    fixture = await createMigratedPostgresFixture();
    await fixture.db.insert(user).values({
      id: ACTOR,
      name: "Synthetic administrator",
      email: `${ACTOR}@example.test`,
      role: "admin",
      updatedAt: now,
    });
    await adminSession("admin-session", new Date(Date.now() - 60_000));
  }, 120_000);
  afterAll(async () => {
    await fixture?.stop();
  });
  beforeEach(() => {
    authFixture.sessionId = "admin-session";
    vi.stubEnv("OPENMAPX_SECRETS_KEY", Buffer.alloc(32, 9).toString("base64url"));
  });

  /** A case in an exact status, verified, without operator-held tasks. */
  async function caseIn(status: RequestStatus, verified = true) {
    const rows = await fixture.db
      .insert(dataSubjectRequest)
      .values({
        kind: "access",
        channel: "email",
        receivedAt: new Date("2026-01-20T12:00:00Z"),
        dueAt: new Date("2026-02-20T12:00:00Z"),
        status,
        ...(verified ? { identityMethod: "manual" as const, identityVerifiedAt: now } : {}),
      })
      .returning();
    return itemAt(rows, 0);
  }

  async function app(options: Record<string, unknown> = {}) {
    const instance = Fastify();
    await instance.register(privacyAdminRoute, {
      prefix: "/api",
      database: fixture.db,
      ...options,
    });
    return instance;
  }

  describe("every decision pair through the transition table", () => {
    const pairs = REQUEST_STATUSES.flatMap((from) => DECISIONS.map((to) => [from, to] as const));
    it.each(pairs)("%s -> %s", async (from, to) => {
      const request = await caseIn(from);
      const decide = service().recordDecision({
        requestId: request.id,
        version: request.version,
        decision: to,
        reasonCode: "table-check",
        actorId: ACTOR,
        idempotencyKey: `decision-${randomUUID()}`,
      });
      if (from === "completed" || from === "refused") {
        await expect(decide).rejects.toMatchObject({
          code: "CASE_DECISION_NOT_ALLOWED",
          statusCode: 409,
        });
      } else if (isValidRequestTransition(from, to)) {
        await expect(decide).resolves.toMatchObject({ status: to, version: request.version + 1 });
        const [event] = await fixture.db
          .select({
            eventType: dataSubjectRequestEvent.eventType,
            payload: dataSubjectRequestEvent.payload,
          })
          .from(dataSubjectRequestEvent)
          .where(eq(dataSubjectRequestEvent.requestId, request.id));
        expect(event?.eventType).toBe("status_changed");
        expect(event?.payload).toMatchObject({ from, to });
      } else {
        await expect(decide).rejects.toMatchObject({
          code: "INVALID_TRANSITION",
          statusCode: 409,
        });
        expect((await service().getById(request.id)).status).toBe(from);
      }
    });
  });

  it("starts work only after the requester's identity is verified", async () => {
    const request = await caseIn("open", false);
    await expect(
      service().recordDecision({
        requestId: request.id,
        version: request.version,
        decision: "in_progress",
        reasonCode: "start",
        actorId: ACTOR,
        idempotencyKey: `start-${request.id}`,
      }),
    ).rejects.toMatchObject({ code: "IDENTITY_REQUIRED", statusCode: 409 });
    const server = await app();
    try {
      const verify = () =>
        server.inject({
          method: "POST",
          url: `/api/privacy/admin/requests/${request.id}/identity`,
          headers: { "idempotency-key": `verify-${request.id}` },
          payload: { version: request.version, reasonCode: "letter-signature-checked" },
        });
      const first = await verify();
      expect(first.statusCode, first.body).toBe(200);
      expect(first.json().request).toMatchObject({
        status: "in_progress",
        identityMethod: "manual",
      });
      // The same key and operation replays; a second verification is refused.
      expect((await verify()).statusCode).toBe(200);
      const second = await server.inject({
        method: "POST",
        url: `/api/privacy/admin/requests/${request.id}/identity`,
        headers: { "idempotency-key": `verify-again-${request.id}` },
        payload: { version: request.version + 1, reasonCode: "again" },
      });
      expect(second.statusCode).toBe(409);
      expect(second.json()).toEqual({
        error: "Conflict",
        code: "IDENTITY_VERIFICATION_NOT_ALLOWED",
      });
    } finally {
      await server.close();
    }
  });

  it("maps errors from every layer through one privacy reply", async () => {
    const request = await caseIn("in_progress");
    const failing = { recordDecision: async () => Promise.reject(new Error("database is down")) };
    const server = await app();
    const broken = await app({ service: failing });
    try {
      const decide = (payload: unknown, key = randomUUID()) =>
        server.inject({
          method: "POST",
          url: `/api/privacy/admin/requests/${request.id}/decision`,
          headers: { "idempotency-key": key },
          payload: payload as Record<string, unknown>,
        });
      const invalid = await decide({ version: 1, decision: "open", reasonCode: "x" });
      expect(invalid.statusCode).toBe(400);
      const stale = await decide({ version: 99, decision: "refused", reasonCode: "scope" });
      expect(stale.statusCode).toBe(409);
      expect(stale.json()).toEqual({ error: "Conflict", code: "REQUEST_VERSION_CONFLICT" });
      const missing = await server.inject({
        method: "GET",
        url: `/api/privacy/admin/requests/${randomUUID()}`,
      });
      expect(missing.statusCode).toBe(404);
      expect(missing.json()).toEqual({ error: "Not Found", code: "REQUEST_NOT_FOUND" });
      const outage = await broken.inject({
        method: "POST",
        url: `/api/privacy/admin/requests/${request.id}/decision`,
        headers: { "idempotency-key": randomUUID() },
        payload: { version: 1, decision: "refused", reasonCode: "scope" },
      });
      expect(outage.statusCode).toBe(503);
      expect(outage.json()).toEqual({
        error: "Service Unavailable",
        code: "PRIVACY_SERVICE_UNAVAILABLE",
      });
      const completed = await caseIn("completed");
      const terminal = await server.inject({
        method: "POST",
        url: `/api/privacy/admin/requests/${completed.id}/decision`,
        headers: { "idempotency-key": randomUUID() },
        payload: { version: completed.version, decision: "refused", reasonCode: "late" },
      });
      expect(terminal.statusCode).toBe(409);
      expect(terminal.json()).toEqual({ error: "Conflict", code: "CASE_DECISION_NOT_ALLOWED" });
    } finally {
      await server.close();
      await broken.close();
    }
  });

  describe("creating a case with an Idempotency-Key", () => {
    const body = (locator: string, channel = "email") => ({
      channel,
      kind: "access",
      subject: { locatorType: "email", locator, accountState: "unknown" },
      locale: "en",
      timeZone: "UTC",
    });
    const post = (server: Awaited<ReturnType<typeof app>>, key: string, payload: unknown) =>
      server.inject({
        method: "POST",
        url: "/api/privacy/admin/requests",
        headers: { "idempotency-key": key },
        payload: payload as Record<string, unknown>,
      });
    const caseCount = async () =>
      (await fixture.db.select({ id: dataSubjectRequest.id }).from(dataSubjectRequest)).length;

    it("returns the first case when the same key is replayed for a subject without an account", async () => {
      const key = `create-${randomUUID()}`;
      const locator = `${randomUUID()}@example.test`;
      const server = await app();
      try {
        const before = await caseCount();
        const first = await post(server, key, body(locator));
        const second = await post(server, key, body(locator));
        expect(first.statusCode, first.body).toBe(202);
        expect(second.statusCode, second.body).toBe(202);
        expect(second.json().request.id).toBe(first.json().request.id);
        const changed = await post(server, key, body(`${randomUUID()}@example.test`));
        expect(changed.statusCode).toBe(409);
        expect(await caseCount()).toBe(before + 1);
        const events = await fixture.db
          .select()
          .from(dataSubjectRequestEvent)
          .where(eq(dataSubjectRequestEvent.idempotencyKey, key));
        expect(events).toHaveLength(1);
      } finally {
        await server.close();
      }
    });

    it("serializes two concurrent creates with the same key into one case", async () => {
      const key = `create-${randomUUID()}`;
      const locator = `${randomUUID()}@example.test`;
      const server = await app();
      try {
        const before = await caseCount();
        const [a, b] = await Promise.all([
          post(server, key, body(locator)),
          post(server, key, body(locator)),
        ]);
        expect(a.statusCode, a.body).toBe(202);
        expect(b.statusCode, b.body).toBe(202);
        expect(b.json().request.id).toBe(a.json().request.id);
        expect(await caseCount()).toBe(before + 1);
      } finally {
        await server.close();
      }
    });

    it("creates a separate case for a different key", async () => {
      const locator = `${randomUUID()}@example.test`;
      const server = await app();
      try {
        const before = await caseCount();
        const first = await post(server, `create-${randomUUID()}`, body(locator));
        const second = await post(server, `create-${randomUUID()}`, body(locator));
        expect(first.statusCode, first.body).toBe(202);
        expect(second.statusCode, second.body).toBe(202);
        expect(second.json().request.id).not.toBe(first.json().request.id);
        expect(await caseCount()).toBe(before + 2);
      } finally {
        await server.close();
      }
    });

    it("refuses a key reused with a different request", async () => {
      const key = `create-${randomUUID()}`;
      const locator = `${randomUUID()}@example.test`;
      const server = await app();
      try {
        const before = await caseCount();
        const first = await post(server, key, body(locator));
        expect(first.statusCode, first.body).toBe(202);
        const changed = await post(server, key, body(locator, "post"));
        expect(changed.statusCode, changed.body).toBe(409);
        expect(changed.json()).toEqual({ error: "Conflict", code: "IDEMPOTENCY_KEY_REUSED" });
        expect(await caseCount()).toBe(before + 1);
      } finally {
        await server.close();
      }
    });
  });

  it("rejects a changed replay of the same idempotency key", async () => {
    const request = await caseIn("in_progress");
    const key = `same-${request.id}`;
    await service().recordDecision({
      requestId: request.id,
      version: request.version,
      decision: "waiting_on_requester",
      reasonCode: "need-id",
      actorId: ACTOR,
      idempotencyKey: key,
    });
    await expect(
      service().recordDecision({
        requestId: request.id,
        version: request.version,
        decision: "waiting_on_requester",
        reasonCode: "different",
        actorId: ACTOR,
        idempotencyKey: key,
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED", statusCode: 409 });
  });

  it("keeps extensions inside the original maximum", async () => {
    const request = await caseIn("in_progress");
    const extended = await service().recordExtension({
      requestId: request.id,
      version: request.version,
      extendedUntil: new Date("2026-03-20T12:00:00Z"),
      extensionNotifiedAt: new Date("2026-02-01T12:00:00Z"),
      reasonCode: "complexity",
      actorId: ACTOR,
      idempotencyKey: `extend-${request.id}`,
    });
    await expect(
      service().recordExtension({
        requestId: request.id,
        version: extended.version,
        extendedUntil: new Date("2026-05-01T12:00:00Z"),
        extensionNotifiedAt: new Date("2026-02-01T12:00:00Z"),
        reasonCode: "complexity",
        actorId: ACTOR,
        idempotencyKey: `extend-again-${request.id}`,
      }),
    ).rejects.toMatchObject({ code: "INVALID_EXTENSION" });
    const closed = await caseIn("refused");
    await expect(
      service().recordExtension({
        requestId: closed.id,
        version: closed.version,
        extendedUntil: new Date("2026-03-20T12:00:00Z"),
        extensionNotifiedAt: new Date("2026-02-01T12:00:00Z"),
        reasonCode: "complexity",
        actorId: ACTOR,
        idempotencyKey: `extend-closed-${closed.id}`,
      }),
    ).rejects.toMatchObject({ code: "EXTENSION_NOT_ALLOWED" });
  });

  it("names the extension of each task an export opened", async () => {
    const { setSubjectDataIntegrationSource } = await import("./extension-handlers");
    const request = await service().create({
      channel: "email",
      kind: "access",
      subject: { locatorType: "email", locator: "named@example.test", accountState: "unknown" },
      actorUserId: ACTOR,
      locale: "en",
      timeZone: "UTC",
    });
    await service().recordExtensionsLeftOut(request.id, [
      { integrationId: "acme-tracker", warningCode: "extension-not-loaded" },
      { integrationId: "gone-ext", warningCode: "extension-not-installed" },
    ]);
    setSubjectDataIntegrationSource(() => [
      {
        id: "acme-tracker",
        manifest: { id: "acme-tracker", name: "Acme\ntracker" },
        config: {},
        directory: "/integrations/acme-tracker",
        isBuiltIn: false,
        enabled: true,
        providers: new Map(),
        strings: {},
        loadState: "failed",
        shutdownHandlers: [],
      } as unknown as import("@openmapx/integration-framework").LoadedIntegration,
    ]);
    const server = await app();
    try {
      const detail = await server.inject({
        method: "GET",
        url: `/api/privacy/admin/requests/${request.id}`,
      });
      expect(detail.statusCode, detail.body).toBe(200);
      const tasks = detail.json().tasks as Array<Record<string, unknown>>;
      expect(
        tasks
          .filter((task) => task.source === "extension")
          .map(({ registrationId, integrationName }) => ({ registrationId, integrationName })),
      ).toEqual([
        { registrationId: "extension:acme-tracker", integrationName: "Acme tracker" },
        { registrationId: "extension:gone-ext", integrationName: "gone-ext" },
      ]);
      expect(
        tasks
          .filter((task) => task.source !== "extension")
          .every((task) => !("integrationName" in task)),
      ).toBe(true);
    } finally {
      setSubjectDataIntegrationSource(null);
      await server.close();
    }
  });

  it("resolves operator-held tasks with one action each, then completes the case", async () => {
    const request = await service().create({
      channel: "email",
      kind: "access",
      subject: { locatorType: "email", locator: "case@example.test", accountState: "unknown" },
      actorUserId: ACTOR,
      locale: "en",
      timeZone: "UTC",
    });
    const server = await app();
    try {
      let version = (
        await service().verifyIdentity({
          requestId: request.id,
          version: request.version,
          reasonCode: "email-reply-checked",
          actorId: ACTOR,
          idempotencyKey: `verify-${request.id}`,
        })
      ).version;
      const detail = await server.inject({
        method: "GET",
        url: `/api/privacy/admin/requests/${request.id}`,
      });
      expect(detail.statusCode, detail.body).toBe(200);
      expect(detail.json().capabilities).toMatchObject({
        verifyIdentity: false,
        resolveTasks: true,
        export: false,
        reasons: { export: "subject-account-unknown" },
      });
      for (const task of detail.json().tasks as Array<{ id: string }>) {
        const resolved = await server.inject({
          method: "POST",
          url: `/api/privacy/admin/requests/${request.id}/tasks/${task.id}/resolution`,
          headers: { "idempotency-key": `resolve-${task.id}` },
          payload: { version, reasonCode: "checked" },
        });
        expect(resolved.statusCode, resolved.body).toBe(200);
        version = resolved.json().request.version;
      }
      const tasks = await fixture.db
        .select({ status: dataSubjectRequestTask.status })
        .from(dataSubjectRequestTask)
        .where(eq(dataSubjectRequestTask.requestId, request.id));
      expect(tasks.every((task) => task.status === "resolved")).toBe(true);
      const completed = await server.inject({
        method: "POST",
        url: `/api/privacy/admin/requests/${request.id}/decision`,
        headers: { "idempotency-key": `complete-${request.id}` },
        payload: { version, decision: "completed", reasonCode: "answered-by-post" },
      });
      expect(completed.statusCode, completed.body).toBe(200);
      expect(completed.json().request.status).toBe("completed");
    } finally {
      await server.close();
    }
  });

  it("exports an assisted subject only with a fresh purpose-bound administrator proof", async () => {
    for (const [key, value] of Object.entries({
      LEGAL_CONTROLLER_NAME: "Admin Export Controller",
      LEGAL_CONTROLLER_STREET: "Test Street 1",
      LEGAL_CONTROLLER_POSTAL_CODE: "10115",
      LEGAL_CONTROLLER_CITY: "Berlin",
      LEGAL_CONTROLLER_COUNTRY: "Germany",
      LEGAL_CONTROLLER_EMAIL: "privacy@example.test",
      LEGAL_DATA_REQUEST_EMAIL: "privacy@example.test",
      LEGAL_DEPLOYMENT_JURISDICTION: "DE-BE",
      LEGAL_SUPERVISORY_AUTHORITY_NAME: "Test Supervisory Authority",
      LEGAL_PRIVACY_SOURCES: "[]",
    }))
      vi.stubEnv(key, value);
    const subjectId = `assisted-subject-${randomUUID()}`;
    await fixture.db
      .insert(user)
      .values({ id: subjectId, name: "Assisted subject", email: `${subjectId}@example.test` });
    const created = await service().create({
      channel: "post",
      kind: "access_and_portability",
      subject: { locatorType: "user_id", locator: subjectId, accountState: "current" },
      actorUserId: ACTOR,
      locale: "en",
      timeZone: "UTC",
    });
    const request = await service().verifyIdentity({
      requestId: created.id,
      version: created.version,
      reasonCode: "postal-identity-checked",
      actorId: ACTOR,
      idempotencyKey: `verify-${created.id}`,
    });
    const server = await app({
      exportSources: { openmapx: { offlinePrincipalKey: Buffer.alloc(32, 3) } },
    });
    try {
      const exportCase = (headers: Record<string, string>) =>
        server.inject({
          method: "POST",
          url: `/api/privacy/admin/requests/${request.id}/export`,
          headers,
          payload: {},
        });
      // No proof at all.
      const without = await exportCase({ "x-admin-reauth-proof": randomUUID() });
      expect(without.statusCode).toBe(409);
      expect(without.json()).toEqual({ error: "Conflict", code: "REAUTHENTICATION_REQUIRED" });

      // A completed ceremony: started in one session, finished by a new sign-in.
      const ceremony = await new AdminActionReauthentication(fixture.db).start({
        actorId: ACTOR,
        startingSessionId: "admin-session",
        purpose: "privacy.export",
        targetId: request.id,
      });
      // The new sign-in happens after the ceremony started, never in the future.
      await new Promise((resolve) => setTimeout(resolve, 20));
      const signedInAt = new Date();
      await adminSession("admin-fresh-session", signedInAt);
      await new AdminActionReauthentication(fixture.db).complete({
        challengeId: ceremony.challengeId,
        nonce: ceremony.nonce,
        session: {
          id: "admin-fresh-session",
          userId: ACTOR,
          method: "password",
          authenticatedAt: signedInAt,
          mfaConfigured: false,
        },
      });
      authFixture.sessionId = "admin-fresh-session";
      const headers = {
        "x-admin-reauth-proof": ceremony.challengeId,
        cookie: `__Host-openmapx-admin-reauth=${ceremony.nonce.toString("base64url")}`,
      };
      const exported = await exportCase(headers);
      expect(exported.statusCode, exported.body).toBe(200);
      expect(exported.headers["content-type"]).toBe("application/zip");
      expect(exported.headers["cache-control"]).toBe("private, no-store");
      const zip = exported.rawPayload;
      expect(zip.includes(Buffer.from("openmapx-data-export/manifest.json"))).toBe(true);
      expect(zip.readUInt32LE(zip.length - 22)).toBe(0x06054b50);
      // The proof is spent: a replay needs a new sign-in.
      const replay = await exportCase(headers);
      expect(replay.statusCode).toBe(409);
      // An administrator export never completes the case on its own.
      expect((await service().getById(request.id)).status).toBe("in_progress");
    } finally {
      await server.close();
    }
  }, 60_000);

  /** A completed privacy.export proof for one case, signed in by a new session. */
  async function exportProof(requestId: string) {
    const ceremony = await new AdminActionReauthentication(fixture.db).start({
      actorId: ACTOR,
      startingSessionId: "admin-session",
      purpose: "privacy.export",
      targetId: requestId,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const signedInAt = new Date();
    const sessionId = `admin-proof-${randomUUID()}`;
    await adminSession(sessionId, signedInAt);
    await new AdminActionReauthentication(fixture.db).complete({
      challengeId: ceremony.challengeId,
      nonce: ceremony.nonce,
      session: {
        id: sessionId,
        userId: ACTOR,
        method: "password",
        authenticatedAt: signedInAt,
        mfaConfigured: false,
      },
    });
    authFixture.sessionId = sessionId;
    return {
      "x-admin-reauth-proof": ceremony.challengeId,
      cookie: `__Host-openmapx-admin-reauth=${ceremony.nonce.toString("base64url")}`,
    };
  }

  it("leaves the proof unspent when a complete export is refused during collection", async () => {
    const row = await caseIn("in_progress");
    await fixture.db
      .update(dataSubjectRequest)
      .set({ userId: ACTOR })
      .where(eq(dataSubjectRequest.id, row.id));
    const headers = await exportProof(row.id);
    const server = await app();
    const dispose = vi.fn(async () => {});
    const prepare = vi
      .spyOn(await import("./subject-export"), "prepareSubjectExport")
      .mockImplementationOnce(async () => {
        await service().recordDecision({
          requestId: row.id,
          version: row.version,
          decision: "refused",
          reasonCode: "identity-not-confirmed",
          actorId: ACTOR,
          idempotencyKey: `refuse-${row.id}`,
        });
        return {
          filename: "test.zip",
          extensionsLeftOut: [],
          dispose,
          write: async (sink) => {
            sink.end("PK");
          },
        };
      });
    try {
      const response = await server.inject({
        method: "POST",
        url: `/api/privacy/admin/requests/${row.id}/export`,
        headers,
        payload: {},
      });
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ code: "REQUEST_NOT_ACTIVE" });
      expect(dispose).toHaveBeenCalledOnce();
      const [proof] = await fixture.db
        .select()
        .from(adminActionReauthentication)
        .where(eq(adminActionReauthentication.id, headers["x-admin-reauth-proof"]));
      expect(proof?.consumedAt).toBeNull();
    } finally {
      prepare.mockRestore();
      await server.close();
    }
  });

  it("offers the administrator export only for assisted requests", async () => {
    const subjectId = `self-service-subject-${randomUUID()}`;
    await fixture.db
      .insert(user)
      .values({ id: subjectId, name: "Self-service subject", email: `${subjectId}@example.test` });
    const selfService = await service().create({
      channel: "self_service",
      kind: "access",
      userId: subjectId,
      locale: "en",
      timeZone: "UTC",
    });
    const server = await app();
    try {
      const detail = await server.inject({
        method: "GET",
        url: `/api/privacy/admin/requests/${selfService.id}`,
      });
      expect(detail.json().capabilities).toMatchObject({
        export: false,
        reasons: { export: "self-service-request" },
      });
    } finally {
      await server.close();
    }
    await expect(service().beginAdminExport(selfService.id, ACTOR)).rejects.toMatchObject({
      code: "ASSISTED_REQUEST_REQUIRED",
      statusCode: 409,
    });
  });

  it("records an export failure when an administrator export cannot be prepared", async () => {
    const created = await service().create({
      channel: "email",
      kind: "access",
      subject: { locatorType: "email", locator: "unknown@example.test", accountState: "unknown" },
      actorUserId: ACTOR,
      locale: "en",
      timeZone: "UTC",
    });
    const request = await service().verifyIdentity({
      requestId: created.id,
      version: created.version,
      reasonCode: "reply-checked",
      actorId: ACTOR,
      idempotencyKey: `verify-${created.id}`,
    });
    const headers = await exportProof(request.id);
    const server = await app();
    try {
      const response = await server.inject({
        method: "POST",
        url: `/api/privacy/admin/requests/${request.id}/export`,
        headers,
        payload: {},
      });
      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({
        error: "Conflict",
        code: "EXACT_SUBJECT_LOCATOR_REQUIRED",
      });
      const events = await fixture.db
        .select({
          eventType: dataSubjectRequestEvent.eventType,
          payload: dataSubjectRequestEvent.payload,
        })
        .from(dataSubjectRequestEvent)
        .where(eq(dataSubjectRequestEvent.requestId, request.id));
      expect(events).toEqual(
        expect.arrayContaining([
          { eventType: "export_started", payload: {} },
          { eventType: "export_failed", payload: { reasonCode: "export-preparation-failed" } },
        ]),
      );
    } finally {
      await server.close();
    }
  });

  it("tells administrators what the privacy setup lacks for an assisted export", async () => {
    const row = await caseIn("in_progress");
    await fixture.db
      .update(dataSubjectRequest)
      .set({ userId: ACTOR })
      .where(eq(dataSubjectRequest.id, row.id));
    const headers = await exportProof(row.id);
    const server = await app();
    vi.stubEnv("LEGAL_CONTROLLER_NAME", "");
    try {
      const response = await server.inject({
        method: "POST",
        url: `/api/privacy/admin/requests/${row.id}/export`,
        headers,
        payload: {},
      });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ code: "PRIVACY_CONFIGURATION_INCOMPLETE" });
      const events = await fixture.db
        .select({ payload: dataSubjectRequestEvent.payload })
        .from(dataSubjectRequestEvent)
        .where(eq(dataSubjectRequestEvent.requestId, row.id));
      expect(events).toContainEqual({ payload: { reasonCode: "privacy-setup-incomplete" } });
      const [notice] = await fixture.db
        .select()
        .from(attentionItem)
        .where(eq(attentionItem.key, "privacy-setup-incomplete"));
      expect(notice?.detail).toContain("“Controller name” is missing.");
    } finally {
      await server.close();
    }
  });

  it.each([
    {
      code: "SUBJECT_LOCATOR_UNREADABLE",
      reason: "subject-locator-unreadable",
      statusCode: 503,
      error: "Service Unavailable",
    },
    {
      code: "SUBJECT_LOCATOR_CONFLICT",
      reason: "subject-locator-conflict",
      statusCode: 409,
      error: "Conflict",
    },
  ])("blocks administrator delivery with $code", async ({ code, reason, statusCode, error }) => {
    const subjectId = `locator-subject-${randomUUID()}`;
    const created = await service().create({
      channel: "post",
      kind: "access",
      subject: { locatorType: "user_id", locator: subjectId, accountState: "inaccessible" },
      actorUserId: ACTOR,
      locale: "en",
      timeZone: "UTC",
    });
    await service().verifyIdentity({
      requestId: created.id,
      version: created.version,
      reasonCode: "letter-checked",
      actorId: ACTOR,
      idempotencyKey: `verify-${created.id}`,
    });
    if (code === "SUBJECT_LOCATOR_CONFLICT") {
      const linked = randomUUID();
      await fixture.db
        .insert(user)
        .values({ id: linked, name: "Linked", email: `${linked}@example.test` });
      await fixture.db
        .update(dataSubjectRequest)
        .set({ userId: linked })
        .where(eq(dataSubjectRequest.id, created.id));
    } else {
      vi.stubEnv("OPENMAPX_SECRETS_KEY", Buffer.alloc(32, 10).toString("base64url"));
    }
    const row = await service().getById(created.id);
    expect(() => service().subjectUserId(row)).toThrow(
      expect.objectContaining({ code, statusCode }),
    );
    const server = await app();
    try {
      const detail = await server.inject({
        method: "GET",
        url: `/api/privacy/admin/requests/${created.id}`,
      });
      expect(detail.statusCode).toBe(200);
      expect(detail.json().capabilities).toMatchObject({
        export: false,
        reasons: { export: reason },
      });
      const exported = await server.inject({
        method: "POST",
        url: `/api/privacy/admin/requests/${created.id}/export`,
        headers: await exportProof(created.id),
        payload: {},
      });
      expect(exported.statusCode).toBe(statusCode);
      expect(exported.json()).toEqual({
        error,
        code,
      });
    } finally {
      await server.close();
    }
  });

  it("keeps the sealed assisted locator when deletion clears the preservation link", async () => {
    const linked = `linked-ä-${randomUUID()}`;
    await fixture.db
      .insert(user)
      .values({ id: linked, name: "Linked", email: `${linked}@example.test` });
    const created = await service().create({
      channel: "post",
      kind: "access",
      subject: { locatorType: "user_id", locator: linked, accountState: "inaccessible" },
      actorUserId: ACTOR,
    });
    const before = await service().getById(created.id);
    expect(before).toMatchObject({ userId: null, preservationUserId: linked });
    expect(service().subjectUserId(before)).toBe(linked);
    await fixture.db.delete(user).where(eq(user.id, linked));
    const after = await service().getById(created.id);
    expect(after).toMatchObject({
      userId: null,
      preservationUserId: null,
      accountState: "deleted",
    });
    expect(service().subjectUserId(after)).toBe(linked);
  });

  it("refuses a locator copied into another case", async () => {
    const open = async (subjectId: string) =>
      service().create({
        channel: "post",
        kind: "access",
        subject: { locatorType: "user_id", locator: subjectId, accountState: "inaccessible" },
        actorUserId: ACTOR,
        locale: "en",
        timeZone: "UTC",
      });
    const source = await open(`moved-locator-source-${randomUUID()}`);
    const target = await open(`moved-locator-target-${randomUUID()}`);
    const sourceRow = await service().getById(source.id);
    await fixture.db
      .update(dataSubjectRequest)
      .set({
        locatorCiphertext: sourceRow.locatorCiphertext,
        locatorIv: sourceRow.locatorIv,
        locatorTag: sourceRow.locatorTag,
        locatorKeyVersion: sourceRow.locatorKeyVersion,
      })
      .where(eq(dataSubjectRequest.id, target.id));

    expect(service().subjectUserId(sourceRow)).toMatch(/^moved-locator-source-/);
    const targetRow = await service().getById(target.id);
    expect(() => service().subjectUserId(targetRow)).toThrow(
      expect.objectContaining({ code: "SUBJECT_LOCATOR_UNREADABLE", statusCode: 503 }),
    );
  });

  it("exports the case actions a staff member took, without the person the case concerns", async () => {
    const subjectEmail = `handled-${randomUUID()}@example.test`;
    const created = await service().create({
      channel: "email",
      kind: "access",
      subject: { locatorType: "email", locator: subjectEmail, accountState: "unknown" },
      actorUserId: ACTOR,
      locale: "en",
      timeZone: "UTC",
    });
    await service().verifyIdentity({
      requestId: created.id,
      version: created.version,
      reasonCode: "letter-signature-checked",
      actorId: ACTOR,
      idempotencyKey: `verify-handled-${created.id}`,
    });
    // The staff member's own self-service request is theirs as its subject,
    // not as its handler.
    const own = await service().create({
      channel: "self_service",
      kind: "portability",
      userId: ACTOR,
      actorUserId: ACTOR,
      locale: "en",
      timeZone: "UTC",
    });
    const { streamOpenMapxRegistrationRecords } = await import("./openmapx-collectors");
    const { stableRecordId } = await import("./collectors");
    const records = [];
    for await (const row of streamOpenMapxRegistrationRecords("privacy-case-handling-attribution", {
      userId: ACTOR,
      cutoffAt: new Date(now.getTime() + 60_000),
      database: fixture.db,
    }))
      records.push(row);
    const caseRef = (id: string) => stableRecordId("privacy-identifier", id);
    const handled = records.filter((row) => row.data.caseRef === caseRef(created.id));
    expect(handled.map((row) => row.data.eventType ?? row.data.template).sort()).toEqual([
      "admin_new_request",
      "received",
      "status_changed",
    ]);
    for (const row of handled.filter((record) => record.data.eventType))
      expect(row.data).toMatchObject({ actor: "subject", caseKind: "access" });
    // A status change says which status the staff member set.
    expect(handled.find((row) => row.data.eventType === "status_changed")?.data).toMatchObject({
      toStatus: expect.stringMatching(/^(in_progress|waiting_on_requester|completed|refused)$/),
    });
    expect(handled.find((row) => row.data.eventType === "received")?.data).not.toHaveProperty(
      "toStatus",
    );
    // Only the alert about the self-service request is the handler's; its
    // events are the subject's own.
    expect(
      records.filter((row) => row.data.caseRef === caseRef(own.id)).map((row) => row.data.template),
    ).toEqual(["admin_new_request"]);
    const exported = JSON.stringify(records);
    expect(exported).not.toContain(subjectEmail);
    expect(exported).not.toContain(created.id);
    expect(exported).not.toContain("letter-signature-checked");
  });
});
