import type postgres from "postgres";

/**
 * Why the API and data-manager refuse to start on a restored database whose
 * erasure journal has not been replayed. Every later release prints the same
 * text, because an operator follows it on whichever release is installed.
 */
export const RESTORE_REPLAY_PENDING_MESSAGE =
  "This database was restored and the erasure journal has not been replayed. Run `openmapx backup replay-erasures`.";

export class RestoreReplayPendingError extends Error {
  override readonly name = "RestoreReplayPendingError";

  constructor(message = RESTORE_REPLAY_PENDING_MESSAGE) {
    super(message);
  }
}

/**
 * Refuses when the database holds a restore's replay marker. A restore brings
 * the marker in with the restored data and clears it only once every retained
 * erasure request has been replayed and the jobs the backup caught in progress
 * are closed, so a process that started in between would serve deleted
 * accounts or adopt jobs whose host effects belong to another timeline. A
 * database without the table, before its first migration, passes.
 */
export async function assertNoPendingRestoreReplay(sql: postgres.Sql): Promise<void> {
  const [table] = await sql<{ present: boolean }[]>`
    SELECT to_regclass('public.restore_replay_pending') IS NOT NULL AS present`;
  if (!table?.present) return;
  const pending = await sql`SELECT 1 FROM public.restore_replay_pending LIMIT 1`;
  if (pending.length > 0) throw new RestoreReplayPendingError();
}
