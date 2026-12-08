import { HOST_MUTATING_JOB_TYPES } from "@openmapx/core/api-contracts";
import type { AdminJobType } from "@openmapx/core/jobs";
import { readReleaseStatus } from "./release-status";

/**
 * How old a `release.status` answer the guard may reuse: a route that checks
 * before it enqueues and the enqueue that checks again ask the agent once.
 */
const GUARD_STATUS_MAX_AGE_MS = 2_000;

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

const HOST_MUTATING = new Set<string>(HOST_MUTATING_JOB_TYPES);

/** The jobs that end an open update. */
function endsOpenUpdate(type: AdminJobType, payload: Record<string, unknown>): boolean {
  return (
    (type === "system.update" && payload.operation === "finish") ||
    (type as string) === "system.revert"
  );
}

/**
 * Refuses a host change an administrator asks for while an update is open:
 * every job in `HOST_MUTATING_JOB_TYPES` except an update's finish and the
 * return to the previous release. Jobs the system enqueues without an actor
 * (retention deletes, watchdog restarts) need no configuration maintenance
 * and are not refused. Throws {@link UpdateOpenConflict}, or
 * {@link UpdateOpenUnknown} when the agent cannot tell.
 *
 * It asks the agent, so never call it inside a database transaction.
 */
export async function refuseWhileUpdateOpen(
  type: AdminJobType,
  payload: Record<string, unknown>,
  actorId: string | null,
): Promise<void> {
  if (actorId === null || !HOST_MUTATING.has(type) || endsOpenUpdate(type, payload)) return;
  const status = await readReleaseStatus({ maxAgeMs: GUARD_STATUS_MAX_AGE_MS });
  if ("unavailable" in status || (status.open && !status.update)) throw new UpdateOpenUnknown();
  if (status.open && status.update)
    throw new UpdateOpenConflict(
      status.update.updateId,
      status.update.from.releaseId,
      status.update.to.releaseId,
    );
}
