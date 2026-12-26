import { createApiClient, IMPERSONATION_NOT_ALLOWED } from "@openmapx/core";
import * as sdk from "@openmapx/core/account-sessions-sdk";
import { asc, eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { oauthAccessToken, oauthClient, oauthRefreshToken, session, user } from "../../db/schema";
import { buildTestApp } from "../../test/app";
import { createMigratedPostgresFixture } from "../../test/postgres-fixture";
import { administrationSdkFetch } from "./helpers/administration-sdk-fetch";

const connection = vi.hoisted(() => ({
  db: null as unknown as Awaited<ReturnType<typeof createMigratedPostgresFixture>>["db"],
  /** The session the next request is made with; null when it carries none. */
  sessionId: null as string | null,
  /** Ends that session right after the request was authenticated. */
  endsAfterCheck: false,
}));
vi.mock("../../db/index", () => ({
  get db() {
    return connection.db;
  },
}));
vi.mock("../../auth", () => ({
  auth: {
    api: {
      getSession: async () => {
        if (!connection.sessionId) return null;
        const [row] = await connection.db
          .select()
          .from(session)
          .where(eq(session.id, connection.sessionId));
        if (row && connection.endsAfterCheck)
          await connection.db.delete(session).where(eq(session.id, row.id));
        return row ? { session: row, user: { id: row.userId } } : null;
      },
    },
  },
}));

const HOUR = 60 * 60_000;
const FIREFOX = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:146.0) Gecko/20100101 Firefox/146.0";
const ADDRESS = "203.0.113.7";

describe.skipIf(process.env.OPENMAPX_RUN_DATABASE_TESTS !== "1")(
  "a person's own sessions in migrated PostGIS",
  () => {
    let fixture: Awaited<ReturnType<typeof createMigratedPostgresFixture>>;
    let app: FastifyInstance;
    const client = createApiClient({ baseUrl: "https://maps.example" });

    beforeAll(async () => {
      fixture = await createMigratedPostgresFixture();
      connection.db = fixture.db;
      const { accountSessionsRoute } = await import("../account-sessions");
      app = await buildTestApp(accountSessionsRoute, { prefix: "/api" });
      vi.stubGlobal("fetch", administrationSdkFetch(app));
    }, 120_000);
    afterAll(async () => {
      vi.unstubAllGlobals();
      try {
        await app?.close();
      } finally {
        await fixture?.stop();
      }
    });

    const now = Date.now();
    const row = (id: string, userId: string, hoursAgo: number, more = {}) => ({
      id,
      userId,
      token: `token-of-${id}`,
      ipAddress: ADDRESS,
      userAgent: FIREFOX,
      createdAt: new Date(now - hoursAgo * HOUR),
      updatedAt: new Date(now),
      expiresAt: new Date(now + 24 * HOUR),
      ...more,
    });
    beforeEach(async () => {
      connection.sessionId = "laptop";
      connection.endsAfterCheck = false;
      await fixture.db.delete(user);
      await fixture.db.delete(oauthClient);
      await fixture.db
        .insert(user)
        .values(
          ["ada", "ben", "admin"].map((id) => ({ id, name: id, email: `${id}@example.test` })),
        );
      await fixture.db
        .insert(session)
        .values([
          row("laptop", "ada", 3),
          row("phone", "ada", 1, { userAgent: "node" }),
          row("tablet", "ada", 2),
          row("expired", "ada", 48, { expiresAt: new Date(now - HOUR) }),
          row("support", "ada", 0.5, { impersonatedBy: "admin" }),
          row("ben-laptop", "ben", 1),
          row("admin-laptop", "admin", 4),
          row("admin-phone", "admin", 5),
        ]);
      await fixture.db
        .insert(oauthClient)
        .values({ id: "timeline", clientId: "timeline", redirectUris: [] });
    });

    /** A token a connected service got through one of Ada's sessions. */
    const issued = (id: string, sessionId: string, scopes: string[]) => ({
      id,
      token: `hash-${id}`,
      clientId: "timeline",
      userId: "ada",
      sessionId,
      scopes,
      createdAt: new Date(now),
      expiresAt: new Date(now + HOUR),
    });

    const remaining = async () =>
      (await fixture.db.select({ id: session.id }).from(session).orderBy(asc(session.id))).map(
        ({ id }) => id,
      );
    const ALL = [
      "admin-laptop",
      "admin-phone",
      "ben-laptop",
      "expired",
      "laptop",
      "phone",
      "support",
      "tablet",
    ];

    it("lists the person's current sign-ins, newest first, without credentials or addresses", async () => {
      const response = await sdk.listAccountSessions({ client });
      expect(response.headers.get("cache-control")).toBe("no-store");
      const { sessions } = sdk.unwrapAccountSessionResponse(response);
      expect(sessions.map(({ id }) => id)).toEqual(["support", "phone", "tablet", "laptop"]);
      expect(sessions.filter(({ current }) => current).map(({ id }) => id)).toEqual(["laptop"]);
      expect(
        sessions.filter(({ openedByAdministrator }) => openedByAdministrator).map(({ id }) => id),
      ).toEqual(["support"]);
      expect(sessions[3]).toEqual({
        id: "laptop",
        current: true,
        createdAt: new Date(now - 3 * HOUR).toISOString(),
        expiresAt: new Date(now + 24 * HOUR).toISOString(),
        openedByAdministrator: false,
        browser: "Firefox",
        system: "Windows",
      });
      expect(sessions[1]).toMatchObject({ browser: null, system: null });

      const raw = (await app.inject("/api/me/sessions")).body;
      for (const secret of ["token-of-", ADDRESS, "Mozilla", "node", '"admin"'])
        expect(raw).not.toContain(secret);
    });

    it("refuses requests without a session or for another account", async () => {
      const wrongOwner = { client, headers: { "x-openmapx-expected-user": "ben" } };
      expect((await sdk.listAccountSessions(wrongOwner)).status).toBe(401);
      expect((await sdk.endAccountSession("phone", wrongOwner)).status).toBe(401);
      expect((await sdk.endOtherAccountSessions(wrongOwner)).status).toBe(401);
      connection.sessionId = null;
      for (const response of [
        await sdk.listAccountSessions({ client }),
        await sdk.endAccountSession("phone", { client }),
        await sdk.endOtherAccountSessions({ client }),
      ]) {
        expect(response.status).toBe(401);
        expect(response.headers.get("cache-control")).toBe("no-store");
      }
      expect(await remaining()).toEqual(ALL);
    });

    it("ends one session, and only what connected services got through it", async () => {
      await fixture.db
        .insert(oauthAccessToken)
        .values([issued("phone-access", "phone", []), issued("tablet-access", "tablet", [])]);
      await fixture.db
        .insert(oauthRefreshToken)
        .values([
          issued("phone-refresh", "phone", ["openid"]),
          issued("phone-offline", "phone", ["offline_access"]),
        ]);

      const response = await sdk.endAccountSession("phone", { client });
      expect(response).toMatchObject({ status: 200, data: { ok: true } });
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await remaining()).toEqual(ALL.filter((id) => id !== "phone"));
      const revoked = async (table: typeof oauthAccessToken | typeof oauthRefreshToken) =>
        Object.fromEntries(
          (await fixture.db.select({ id: table.id, revoked: table.revoked }).from(table)).map(
            (token) => [token.id, token.revoked !== null],
          ),
        );
      expect(await revoked(oauthAccessToken)).toEqual({
        "phone-access": true,
        "tablet-access": false,
      });
      expect(await revoked(oauthRefreshToken)).toEqual({
        "phone-refresh": true,
        "phone-offline": false,
      });
    });

    /** Resolves once one request waits for a lock that another connection holds. */
    const oneWaits = () =>
      vi.waitFor(async () => {
        const [waiting] = await fixture.db.execute<{ count: number }>(
          sql`select count(*)::int as count from pg_stat_activity
            where datname = current_database() and cardinality(pg_blocking_pids(pid)) > 0`,
        );
        expect(waiting?.count).toBe(1);
      }, 10_000);

    it("revokes a token a service is being issued while the session ends", async () => {
      let ending: ReturnType<typeof sdk.endAccountSession> | undefined;
      await fixture.db.transaction(async (exchange) => {
        await exchange.insert(oauthAccessToken).values(issued("late-access", "phone", []));
        ending = sdk.endAccountSession("phone", { client });
        await oneWaits();
      });
      expect((await ending)?.status).toBe(200);
      expect(await remaining()).not.toContain("phone");
      const [token] = await fixture.db.select().from(oauthAccessToken);
      expect(token?.revoked).toBeInstanceOf(Date);
    });

    it("refuses a caller whose session ended after the request was authenticated", async () => {
      connection.endsAfterCheck = true;
      for (const send of [
        () => sdk.listAccountSessions({ client }),
        () => sdk.endAccountSession("phone", { client }),
        () => sdk.endOtherAccountSessions({ client }),
      ]) {
        await fixture.db
          .insert(session)
          .values(row("laptop", "ada", 3))
          .onConflictDoNothing();
        expect((await send()).status).toBe(401);
        expect(await remaining()).toEqual(ALL.filter((id) => id !== "laptop"));
      }
    });

    it("refuses a caller whose session expired while the request waited", async () => {
      for (const send of [
        () => sdk.endAccountSession("phone", { client }),
        () => sdk.endOtherAccountSessions({ client }),
      ]) {
        let answer: ReturnType<typeof send> | undefined;
        try {
          await fixture.db.transaction(async (holding) => {
            await holding.select().from(session).where(eq(session.id, "tablet")).for("update");
            answer = send();
            await oneWaits();
            vi.setSystemTime(now + 25 * HOUR);
          });
          expect((await answer)?.status).toBe(401);
        } finally {
          vi.useRealTimers();
        }
        expect(await remaining()).toEqual(ALL);
      }
    });

    it("ends an impersonation opened while the administrator's sessions are being ended", async () => {
      const { endAccountSessions } = await import("../../account/account-sessions");
      let ending: Promise<void> | undefined;
      await fixture.db.transaction(async (holding) => {
        await holding.select().from(session).where(eq(session.id, "admin-laptop")).for("update");
        ending = endAccountSessions(fixture.db, "admin");
        await oneWaits();
        await fixture.db
          .insert(session)
          .values(row("late-support", "ada", 0, { impersonatedBy: "admin" }));
      });
      await ending;
      expect(await remaining()).toEqual(["ben-laptop", "expired", "laptop", "phone", "tablet"]);
    });

    it("lets the person end a session an administrator opened", async () => {
      expect((await sdk.endAccountSession("support", { client })).status).toBe(200);
      expect(await remaining()).toEqual(ALL.filter((id) => id !== "support"));
    });

    it("answers alike for an unknown, an ended and somebody else's session", async () => {
      const answers = [];
      for (const id of ["unknown", "expired", "ben-laptop"]) {
        const { status, data } = await sdk.endAccountSession(id, { client });
        answers.push({ status, data });
      }
      expect(answers).toEqual(Array(3).fill({ status: 200, data: { ok: true } }));
      expect(await remaining()).toContain("ben-laptop");
      expect(await remaining()).toEqual(expect.arrayContaining(["laptop", "phone", "support"]));
    });

    it("refuses to end the session in use", async () => {
      const response = await sdk.endAccountSession("laptop", { client });
      expect(response).toMatchObject({ status: 409, data: { code: "CURRENT_SESSION" } });
      expect(await remaining()).toEqual(ALL);
    });

    it("ends every other session of the person and keeps the one in use", async () => {
      expect((await sdk.endOtherAccountSessions({ client })).status).toBe(200);
      expect(await remaining()).toEqual(["admin-laptop", "admin-phone", "ben-laptop", "laptop"]);
    });

    it("ends an administrator's impersonations with one of their own sessions", async () => {
      connection.sessionId = "admin-laptop";
      for (const id of ["unknown", "laptop"])
        expect((await sdk.endAccountSession(id, { client })).status).toBe(200);
      expect(await remaining()).toEqual(ALL);
      expect((await sdk.endAccountSession("admin-phone", { client })).status).toBe(200);
      expect(await remaining()).toEqual(
        ALL.filter((id) => id !== "admin-phone" && id !== "support"),
      );
    });

    it("lets an impersonating administrator look, but not sign anyone out", async () => {
      connection.sessionId = "support";
      const { sessions } = sdk.unwrapAccountSessionResponse(
        await sdk.listAccountSessions({ client }),
      );
      expect(sessions[0]).toMatchObject({
        id: "support",
        current: true,
        openedByAdministrator: true,
      });
      for (const response of [
        await sdk.endAccountSession("phone", { client }),
        await sdk.endAccountSession("support", { client }),
        await sdk.endOtherAccountSessions({ client }),
      ])
        expect(response).toMatchObject({ status: 403, data: { code: IMPERSONATION_NOT_ALLOWED } });
      expect(await remaining()).toEqual(ALL);
    });
  },
);
