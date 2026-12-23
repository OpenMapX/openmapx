import { isAPIError } from "better-auth/api";
import { and, eq, ne, or } from "drizzle-orm";
import { session } from "../db/schema";
import { type AuthDatabase, currentAuthDatabase } from "./auth-database";

type SessionDatabase = Pick<AuthDatabase, "delete">;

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
  await database
    .delete(session)
    .where(
      or(
        keepSessionId === undefined ? own : and(own, ne(session.id, keepSessionId)),
        eq(session.impersonatedBy, userId),
      ),
    );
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
  await database.delete(session).where(eq(session.impersonatedBy, ended.userId));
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
