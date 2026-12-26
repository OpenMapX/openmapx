import { IMPERSONATION_NOT_ALLOWED } from "@openmapx/core";
import { httpError } from "@openmapx/integration-framework";
import { and, desc, eq, gt } from "drizzle-orm";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { endAccountSession, endAccountSessions } from "../account/account-sessions";
import type { AuthDatabase } from "../account/auth-database";
import { sessionDevice } from "../account/session-device";
import { db } from "../db/index";
import { session } from "../db/schema";
import { getAuthSession, requireAuthHook } from "../utils/require-auth";
import { declareRouteAuth } from "../utils/route-auth";
import { registerAccountSessionsRoute } from "./account-sessions-contract";

/** An administrator signs a person out in the admin panel, which records it. */
const IMPERSONATING = {
  error: "Not available while impersonating an account",
  code: IMPERSONATION_NOT_ALLOWED,
} as const;

/** The caller's session, and whether it is an administrator's impersonation. */
function callerOf(request: FastifyRequest) {
  const { id, userId, impersonatedBy } = getAuthSession(request).session;
  return { sessionId: id, userId, impersonating: Boolean(impersonatedBy) };
}

/**
 * Runs a write unless the caller's own session has ended or expired since the
 * request was authenticated, so a device that was just signed out cannot sign
 * out others. Locks the account's sessions in the order in which they are ended.
 */
async function whileSignedIn(
  caller: ReturnType<typeof callerOf>,
  write: (tx: AuthDatabase) => Promise<void>,
): Promise<void> {
  await db.transaction(async (tx) => {
    const own = await tx
      .select({ id: session.id, expiresAt: session.expiresAt })
      .from(session)
      .where(eq(session.userId, caller.userId))
      .orderBy(session.id)
      .for("update");
    const now = new Date();
    requireCurrent(
      own.filter(({ expiresAt }) => expiresAt > now),
      caller.sessionId,
    );
    await write(tx);
  });
}

function requireCurrent(sessions: { id: string }[], currentId: string): void {
  if (!sessions.some(({ id }) => id === currentId)) throw httpError(401, "Authentication required");
}

/** A person's own sign-ins, without the tokens, addresses and user agents stored with them. */
export const accountSessionsRoute: FastifyPluginAsync = async (fastify) => {
  declareRouteAuth(fastify, "session");

  fastify.addHook("onRequest", async (_request, reply) => {
    reply.header("Cache-Control", "no-store");
  });
  fastify.addHook("onRequest", requireAuthHook);

  registerAccountSessionsRoute(fastify, "listAccountSessions", async (request) => {
    const caller = callerOf(request);
    const rows = await db
      .select({
        id: session.id,
        createdAt: session.createdAt,
        expiresAt: session.expiresAt,
        impersonatedBy: session.impersonatedBy,
        userAgent: session.userAgent,
      })
      .from(session)
      .where(and(eq(session.userId, caller.userId), gt(session.expiresAt, new Date())))
      .orderBy(desc(session.createdAt), desc(session.id));
    requireCurrent(rows, caller.sessionId);
    return {
      sessions: rows.map(({ impersonatedBy, userAgent, ...row }) => ({
        ...row,
        current: row.id === caller.sessionId,
        openedByAdministrator: impersonatedBy !== null,
        ...sessionDevice(userAgent),
      })),
    };
  });

  registerAccountSessionsRoute(fastify, "endAccountSession", async (request, reply) => {
    const caller = callerOf(request);
    if (caller.impersonating) return reply.status(403).send(IMPERSONATING);
    const { id } = request.params;
    if (id === caller.sessionId)
      return reply
        .status(409)
        .send({ error: "Sign out to end the session in use", code: "CURRENT_SESSION" });
    // The answer is the same whether or not this ended anything, so it does not
    // tell whether an ID belongs to somebody else.
    await whileSignedIn(caller, (tx) => endAccountSession(tx, caller.userId, id));
    return { ok: true };
  });

  registerAccountSessionsRoute(fastify, "endOtherAccountSessions", async (request, reply) => {
    const caller = callerOf(request);
    if (caller.impersonating) return reply.status(403).send(IMPERSONATING);
    await whileSignedIn(caller, (tx) => endAccountSessions(tx, caller.userId, caller.sessionId));
    return { ok: true };
  });
};
