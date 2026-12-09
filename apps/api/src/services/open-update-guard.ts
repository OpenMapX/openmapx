import { HOST_MUTATING_JOB_TYPES } from "@openmapx/core/api-contracts";
import type { AdminJobType } from "@openmapx/core/jobs";
import { readReleaseStatus } from "./release-status";

/** An update is open; only finishing it or returning to the previous release goes on. */
export class UpdateOpenConflict extends Error {
  readonly statusCode = 409;
  readonly code = "update_open";

  constructor(
    readonly updateId: string,
    fromRelease: string,
    toRelease: string,
  ) {
    super(`An update to ${toRelease} is open. Finish it or return to ${fromRelease} first.`);
    this.name = "UpdateOpenConflict";
  }
}

/** The operations agent did not say whether an update is open. */
export class UpdateOpenUnknown extends Error {
  readonly statusCode = 409;
  readonly code = "update_open_unknown";

  constructor() {
    super("The operations agent did not report whether an update is open; try again.");
    this.name = "UpdateOpenUnknown";
  }
}

/**
 * The job types refused while an update is open: the shared host-changing
 * list, plus starting the whole stack (it renders a new generation and
 * starts it), restarting a core service and the administrator's backup
 * prune, which the list leaves out. The host CLI refuses its own prune the
 * same way.
 */
const REFUSED_WHILE_OPEN = new Set<string>([
  ...HOST_MUTATING_JOB_TYPES,
  "compose.start",
  "service.core.restart",
  "backup.prune",
] satisfies AdminJobType[]);

/**
 * Admitted while an update is open although the shared list names them.
 * Collecting diagnostics only reads the host and writes a report; nothing it
 * does changes a service, a generation or a volume, and a stuck update is when
 * an operator needs that report most.
 */
const ADMITTED_WHILE_OPEN = new Set<string>([
  "system.diagnostics.collect",
] satisfies AdminJobType[]);

/** The jobs that end an open update. */
function endsOpenUpdate(type: AdminJobType, payload: Record<string, unknown>): boolean {
  return (type === "system.update" && payload.operation === "finish") || type === "system.revert";
}

/**
 * Refuses a host change an administrator asks for while an update is open:
 * every job in `HOST_MUTATING_JOB_TYPES`, starting the stack, restarting a
 * core service and pruning backups, except an update's finish, the return to the previous release
 * and collecting diagnostics. Jobs the system enqueues without an actor
 * (retention deletes, watchdog restarts) need no configuration maintenance
 * and are not refused. Throws {@link UpdateOpenConflict}, or
 * {@link UpdateOpenUnknown} when the agent cannot tell.
 *
 * Every check asks the agent afresh: an earlier answer that no update was
 * open may be stale once the helper settles. Never call it inside a database
 * transaction.
 */
export async function refuseWhileUpdateOpen(
  type: AdminJobType,
  payload: Record<string, unknown>,
  actorId: string | null,
): Promise<void> {
  if (
    actorId === null ||
    !REFUSED_WHILE_OPEN.has(type) ||
    ADMITTED_WHILE_OPEN.has(type) ||
    endsOpenUpdate(type, payload)
  )
    return;
  const status = await readReleaseStatus();
  if ("unavailable" in status || (status.open && !status.update)) throw new UpdateOpenUnknown();
  if (status.open && status.update)
    throw new UpdateOpenConflict(
      status.update.updateId,
      status.update.from.releaseId,
      status.update.to.releaseId,
    );
}
