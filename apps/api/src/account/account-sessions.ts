import { APIError, isAPIError } from "better-auth/api";
import { and, arrayContains, eq, inArray, isNull, ne, not, type SQL } from "drizzle-orm";
import { oauthAccessToken, oauthRefreshToken, session } from "../db/schema";
import { type AuthDatabase, currentAuthDatabase } from "./auth-database";

type SessionDatabase = Pick<AuthDatabase, "select" | "transaction">;

/**
 * Deletes sessions and revokes what a connected service got through them, as
 * Better Auth does on its own routes. Deleting the session alone clears it from
 * those tokens, which then pass as tokens that never had one. Access a person
 * granted beyond the session (`offline_access`) stays.
 *
 * The sessions are locked first. That waits for a token still being issued
 * through one of them, so it is revoked too, and refuses any later one. The
 * order keeps two devices that sign each other out from blocking each other.
 */
async function endSessions(database: SessionDatabase, ending: SQL | undefined): Promise<void> {
  await database.transaction(async (tx) => {
    const locked = await tx
      .select({ id: session.id })
      .from(session)
      .where(ending)
      .orderBy(session.id)
      .for("update");
    const ids = locked.map(({ id }) => id);
    const revoked = new Date();
    await tx
      .update(oauthAccessToken)
      .set({ revoked })
      .where(and(inArray(oauthAccessToken.sessionId, ids), isNull(oauthAccessToken.revoked)));
    await tx
      .update(oauthRefreshToken)
      .set({ revoked })
      .where(
        and(
          inArray(oauthRefreshToken.sessionId, ids),
          isNull(oauthRefreshToken.revoked),
          not(arrayContains(oauthRefreshToken.scopes, ["offline_access"])),
        ),
      );
    await tx.delete(session).where(inArray(session.id, ids));
  });
}

/**
 * Ends every session of an account, and every session it opened on another
 * account by impersonating it. Those belong to the impersonated account, so a
 * delete by owner alone leaves an administrator who lost access signed in there.
 * They are looked up once the account's own sessions are gone, because until
 * then another one can be opened.
 */
export async function endAccountSessions(
  database: SessionDatabase,
  userId: string,
  keepSessionId?: string,
): Promise<void> {
  const own = eq(session.userId, userId);
  await database.transaction(async (tx) => {
    await endSessions(
      tx,
      keepSessionId === undefined ? own : and(own, ne(session.id, keepSessionId)),
    );
    await endSessions(tx, eq(session.impersonatedBy, userId));
  });
}

/**
 * Ends one session of an account, and with it every session the account opened
 * by impersonation. A session that is not the account's changes nothing.
 */
export async function endAccountSession(
  database: SessionDatabase,
  userId: string,
  sessionId: string,
): Promise<void> {
  const own = and(eq(session.userId, userId), eq(session.id, sessionId));
  const [ending] = await database
    .select({ userId: session.userId, expiresAt: session.expiresAt })
    .from(session)
    .where(own);
  if (!ending) return;
  await endSessions(database, own);
  await endImpersonationsWithSession(ending, database);
}

/** The part of a Better Auth database hook context that holds the session a request was made with. */
type SessionHookCtx<Own> = { context: { session?: { session: Own } | null } } | null;

/**
 * Database hook that lets an impersonated session last no longer than the
 * administrator's own. It could otherwise outlive that session, and nothing
 * that ends the administrator's sessions later would find one to end it with.
 */
export function limitImpersonatedSession(
  created: { expiresAt: Date; impersonatedBy?: unknown },
  context: SessionHookCtx<{ expiresAt: Date }>,
): { data: { expiresAt: Date } } | undefined {
  const own = context?.context.session?.session;
  if (!created.impersonatedBy || !own || own.expiresAt >= created.expiresAt) return;
  return { data: { expiresAt: own.expiresAt } };
}

/**
 * Database hook that ends a new impersonated session if the administrator's own
 * has ended since the request was authenticated. Whatever ended that one may
 * have looked for impersonations before this one was stored. The lock waits for
 * an ending that is not committed yet.
 */
export async function requireImpersonatorSession(
  created: { id: string; impersonatedBy?: unknown },
  context: SessionHookCtx<{ id: string }>,
  database: SessionDatabase = currentAuthDatabase(),
): Promise<void> {
  const own = context?.context.session?.session;
  if (!created.impersonatedBy || !own) return;
  const [current] = await database
    .select({ id: session.id })
    .from(session)
    .where(eq(session.id, own.id))
    .for("key share");
  if (current) return;
  await endSessions(database, eq(session.id, created.id));
  throw new APIError("UNAUTHORIZED", {
    code: "UNAUTHORIZED",
    message: "Authentication required",
  });
}

/**
 * Ends an account's impersonations with one of its sessions, which must be gone
 * by then. Also the database hook for the sessions Better Auth itself ends: a
 * ban, a password reset, a sign-out and the administrator's revoke routes.
 * Removing an expired row says nothing about the account's access, so it ends
 * no impersonation.
 */
export async function endImpersonationsWithSession(
  ended: { userId: string; expiresAt: Date },
  database: SessionDatabase = currentAuthDatabase(),
): Promise<void> {
  if (ended.expiresAt <= new Date()) return;
  await endSessions(database, eq(session.impersonatedBy, ended.userId));
}

/** The part of a Better Auth after-hook context the password change reads. */
export interface PasswordChangeCtx {
  path: string;
  context: {
    returned?: unknown;
    session?: { session: { id: string; userId: string } } | null;
    newSession?: { session: { id: string } } | null;
  };
}

/**
 * A changed password ends the account's other sessions. Better Auth does so
 * only when the caller asks, and then replaces the caller's session as well,
 * which would lose the sign-in method recorded for it.
 */
export async function endOtherSessionsAfterPasswordChange(
  ctx: PasswordChangeCtx,
  database: SessionDatabase = currentAuthDatabase(),
): Promise<void> {
  if (ctx.path !== "/change-password") return;
  const { returned, session: current, newSession } = ctx.context;
  if (!current || isAPIError(returned) || returned instanceof Error) return;
  await endAccountSessions(
    database,
    current.session.userId,
    newSession?.session.id ?? current.session.id,
  );
}
