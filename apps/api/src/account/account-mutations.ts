import { createHash } from "node:crypto";
import { APIError } from "better-auth/api";
import { eq } from "drizzle-orm";
import z from "zod/v4";
import { adminAuditLog, user } from "../db/schema";
import { actorUserIdOrNull } from "../utils/actor";
import {
  type AccountMutationContext,
  currentAccountMutation,
  withAccountMutationContext,
} from "./account-context";
import { endAccountSessions } from "./account-sessions";
import { assertAdminCapacity, lockAdminGuard, mapAccountConstraint } from "./admin-invariant";
import {
  type AuthDatabase,
  currentAuthDatabase,
  isTransactionalAuthDatabase,
  withAuthDatabase,
} from "./auth-database";
import { throwIfExtensionBlocksDeletion } from "./extension-deletion-block";
export const accountRoleSchema = z.enum(["user", "admin"]);
export type AccountRole = z.infer<typeof accountRoleSchema>;
export interface AccountMutationIntent {
  actorId: string | null;
  targetId: string | null;
  action: AccountMutationContext["action"];
  mutationKey: string;
  role?: AccountRole;
  internalCreate?: boolean;
  selfServiceDelete?: boolean;
}
class MutationResponseRollback extends Error {
  constructor(readonly response: Response) {
    super("Account mutation failed");
  }
}
export async function assertAccountMutationOutcome<T>(value: T): Promise<T> {
  if (value instanceof Response && value.status >= 400) throw new MutationResponseRollback(value);
  return value;
}
export async function withAccountMutation<T>(
  intent: AccountMutationIntent,
  run: (tx: AuthDatabase) => Promise<T>,
  database: AuthDatabase = currentAuthDatabase(),
): Promise<T> {
  const parent = currentAccountMutation();
  const afterCommit: Array<() => Promise<void>> = parent?.afterCommit ?? [];
  const failures: unknown[] = parent?.failures ?? [];
  const perform = async (tx: AuthDatabase) => {
    await lockAdminGuard(tx);
    if (intent.actorId) {
      const [actor] = await tx.select().from(user).where(eq(user.id, intent.actorId)).for("update");
      if (
        !actor ||
        actor.banned === true ||
        (!(intent.action === "delete" && intent.selfServiceDelete) && actor.role !== "admin")
      )
        throw new APIError("FORBIDDEN", {
          code: "FULL_ADMIN_REQUIRED",
          message: "An active full administrator is required",
        });
    } else if (!(intent.action === "create" && intent.internalCreate))
      throw new APIError("UNAUTHORIZED", {
        code: "UNAUTHORIZED",
        message: "Authentication required",
      });
    if (intent.targetId) {
      await assertAdminCapacity(
        tx,
        intent.targetId,
        intent.action === "delete"
          ? { deleted: true }
          : intent.action === "ban"
            ? { banned: true }
            : intent.action === "role"
              ? { role: intent.role }
              : {},
      );
    }
    return withAuthDatabase(tx, () =>
      withAccountMutationContext(
        {
          database: tx,
          actorId: intent.actorId,
          targetId: intent.targetId,
          action: intent.action,
          mutationKey: intent.mutationKey,
          afterCommit,
          failures,
        },
        async () => assertAccountMutationOutcome(await run(tx)),
      ),
    );
  };
  if (parent) {
    if (
      !isTransactionalAuthDatabase() ||
      parent.database !== database ||
      parent.actorId !== intent.actorId ||
      parent.targetId !== intent.targetId ||
      parent.action !== intent.action
    )
      throw Error("Account mutation must remain in its owning transaction");
    // The original owner alone publishes completion after the physical COMMIT.
    // A nested Better Auth operation shares its transaction and completion queue.
    return perform(database);
  }
  if (isTransactionalAuthDatabase())
    throw Error("An owning account mutation is required before entering an auth transaction");
  try {
    const result = await database.transaction(perform);
    for (const complete of afterCommit) await complete().catch(() => {});
    return result;
  } catch (error) {
    if (error instanceof MutationResponseRollback) {
      // Through the auth handler, better-auth answers a database error with a
      // bare 500 response; the error itself was kept when it was caught.
      if (intent.action === "delete")
        for (const failure of failures) await throwIfExtensionBlocksDeletion(failure);
      return error.response as T;
    }
    if (intent.action === "delete") await throwIfExtensionBlocksDeletion(error);
    return mapAccountConstraint(error);
  }
}
/** The only writer of an account's role. It ends the account's sessions and records the change. */
export async function changeAccountRole(
  input: {
    actorId: string;
    userId: string;
    role: AccountRole;
    expectedRole: AccountRole;
    idempotencyKey: string;
  },
  database: AuthDatabase = currentAuthDatabase(),
) {
  const role = accountRoleSchema.parse(input.role);
  return withAccountMutation(
    {
      actorId: input.actorId,
      targetId: input.userId,
      action: "role",
      mutationKey: input.idempotencyKey,
      role,
    },
    async (tx) => {
      const target = await assertAdminCapacity(tx, input.userId, { role }),
        previousRole = target.role ?? "user",
        changed = previousRole !== role;
      if (previousRole !== input.expectedRole)
        throw new APIError("CONFLICT", {
          code: "ROLE_VERSION_CONFLICT",
          message: "Account role changed; reload before retrying",
        });
      if (changed) {
        await tx.update(user).set({ role, updatedAt: new Date() }).where(eq(user.id, input.userId));
        await endAccountSessions(tx, input.userId);
        await tx.insert(adminAuditLog).values({
          actorUserId: input.actorId,
          targetId: input.userId,
          targetType: "user",
          targetUserId: actorUserIdOrNull(input.userId),
          action: "user.role.change",
          details: {
            previousRole,
            role,
            mutationDigest: createHash("sha256").update(input.idempotencyKey).digest("hex"),
          },
        });
      }
      return { userId: input.userId, role, changed };
    },
    database,
  );
}
