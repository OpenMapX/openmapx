import { getSessionAuthAssurance } from "../privacy/session-assurance";
import { currentAuthDatabase } from "./auth-database";

export async function adminSignInRefusal(current: {
  user: { role?: string | null; twoFactorEnabled?: boolean | null };
  session: { id: string; userId: string };
}): Promise<string | undefined> {
  if (current.user.role !== "admin" || !current.user.twoFactorEnabled) return undefined;
  const assurance = await getSessionAuthAssurance(current.session.id, currentAuthDatabase());
  if (!assurance || assurance.userId !== current.session.userId || assurance.method === "federated")
    return "Sign in with your password and second factor to access administration";
  return undefined;
}
