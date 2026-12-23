import { isAPIError } from "better-auth/api";
import { and, arrayContains, eq, inArray, isNull, ne, not, or, type SQL } from "drizzle-orm";
import { oauthAccessToken, oauthRefreshToken, session } from "../db/schema";
import { type AuthDatabase, currentAuthDatabase } from "./auth-database";

type SessionDatabase = Pick<AuthDatabase, "delete" | "select" | "update">;

/**
 * Deletes sessions and revokes what a connected service got through them, as
 * Better Auth does on its own routes. Deleting the session alone clears it from
 * those tokens, which then pass as tokens that never had one. Access a person
 * granted beyond the session (`offline_access`) stays.
 */
async function endSessions(database: SessionDatabase, ending: SQL | undefined): Promise<void> {
  const ids = database.select({ id: session.id }).from(session).where(ending);
  const revoked = new Date();
  await database
    .update(oauthAccessToken)
    .set({ revoked })
    .where(and(inArray(oauthAccessToken.sessionId, ids), isNull(oauthAccessToken.revoked)));
  await database
    .update(oauthRefreshToken)
    .set({ revoked })
    .where(
      and(
        inArray(oauthRefreshToken.sessionId, ids),
        isNull(oauthRefreshToken.revoked),
        not(arrayContains(oauthRefreshToken.scopes, ["offline_access"])),
      ),
    );
  await database.delete(session).where(ending);
}

/**
 * Ends every session of an account, and every session it opened on another
 * account by impersonating it. Those belong to the impersonated account, so a
 * delete by owner alone leaves an administrator who lost access signed in there.
 */
export async function endAccountSessions(
  database: SessionDatabase,
  userId: string,
  keepSessionId?: string,
): Promise<void> {
  const own = eq(session.userId, userId);
  await endSessions(
    database,
    or(
      keepSessionId === undefined ? own : and(own, ne(session.id, keepSessionId)),
      eq(session.impersonatedBy, userId),
    ),
  );
}

/**
 * Database hook that lets an impersonated session last no longer than the
 * administrator's own. It could otherwise outlive that session, and nothing
 * that ends the administrator's sessions later would find one to end it with.
 */
export function limitImpersonatedSession(
  created: { expiresAt: Date; impersonatedBy?: unknown },
  context: { context: { session?: { session: { expiresAt: Date } } | null } } | null,
): { data: { expiresAt: Date } } | undefined {
  const own = context?.context.session?.session;
  if (!created.impersonatedBy || !own || own.expiresAt >= created.expiresAt) return;
  return { data: { expiresAt: own.expiresAt } };
}

/**
 * Database hook for the sessions Better Auth itself ends: a ban, a password
 * reset, a sign-out and every revoke route. Removing an expired row says
 * nothing about the account's access, so it ends no impersonation.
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
