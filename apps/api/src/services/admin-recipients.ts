import { and, eq, isNull, lte, ne, notIlike, or } from "drizzle-orm";
import type { db } from "../db";
import { user } from "../db/schema";

/** Active administrator accounts with a real address, resolved when sending. */
export async function adminRecipients(
  database: Pick<typeof db, "select">,
  now: Date,
): Promise<Array<{ userId: string; email: string }>> {
  return database
    .select({ userId: user.id, email: user.email })
    .from(user)
    .where(activeAdminRecipient(now));
}

/** Accounts from a provider sign-in have a placeholder in the reserved `.invalid` domain. */
export function activeAdminRecipient(now: Date) {
  return and(
    eq(user.role, "admin"),
    ne(user.email, ""),
    notIlike(user.email, "%.invalid"),
    or(isNull(user.banned), eq(user.banned, false), lte(user.banExpires, now)),
  );
}
