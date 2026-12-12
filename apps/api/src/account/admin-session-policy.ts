import type { SessionAuthMethod } from "../db/privacy-auth-schema.js";
import { getSessionAuthAssurance } from "../privacy/session-assurance";
import { currentAuthDatabase } from "./auth-database";

/** Sign-ins that prove the second factor of an administrator who has one. */
const SECOND_FACTOR_METHODS: ReadonlySet<SessionAuthMethod> = new Set([
  "password_totp",
  "password_recovery",
  "passkey",
]);

export async function adminSignInRefusal(current: {
  user: { role?: string | null; twoFactorEnabled?: boolean | null };
  session: { id: string; userId: string };
}): Promise<string | undefined> {
  if (current.user.role !== "admin" || !current.user.twoFactorEnabled) return undefined;
  const assurance = await getSessionAuthAssurance(current.session.id, currentAuthDatabase());
  if (
    !assurance ||
    assurance.userId !== current.session.userId ||
    !SECOND_FACTOR_METHODS.has(assurance.method)
  )
    return "Sign in with your password and second factor to access administration";
  return undefined;
}
