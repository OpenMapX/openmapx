import type { HostExtensionRequest, HostExtensionResponse } from "@openmapx/core/api-contracts";
import { ACTIVE_JOB_STATUSES } from "@openmapx/core/jobs";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import type { db } from "../db";
import { adminJob, adminJobStatusIn } from "../db/admin-job-schema";
import { installedExtension } from "../db/installed-extension-schema";
import { extensionJobPendingRecovery } from "./extension-rollback-retry";
import { EXTENSION_WORKFLOW_JOB_TYPES } from "./extension-workflow";
/**
 * Who asks, where an administrator would: the update guard refuses a request
 * with an asker while an update is open, and the audit row names the host.
 */
export const HOST_EXTENSION_ORIGIN = "host";

export type RefusalReason = Extract<HostExtensionResponse, { outcome: "refused" }>["reason"];
/** A COMMIT failure can mean that only its reply was lost. */
export class UnconfirmedExtensionChange extends Error {}

/** A refusal decided here, answered with its reason. */
export class HostExtensionRefusal extends Error {
  constructor(readonly reason: RefusalReason) {
    super(reason);
  }
}

/** How long an admission waits for another one of the same extension before it is refused busy. */
const ADMISSION_LOCK_TIMEOUT = "10s";
/**
 * Whether a change of the extension is queued or running, and how it is
 * installed, read on the admission's transaction. The jobs are read first: a
 * change that has finished by then has already recorded the installation. The
 * worker must finish an interrupted rollback before publishing any package.
 * Other actions may proceed past a rollback of a different extension.
 */
export async function lockedExtensionState(
  tx: Pick<typeof db, "select">,
  id: string,
  action: HostExtensionRequest["action"] | "settings",
): Promise<{ active: boolean; installationKind: string | null }> {
  const recovering = extensionJobPendingRecovery();
  const jobs = await tx
    .select({ type: adminJob.type, payload: adminJob.payload, recovering })
    .from(adminJob)
    .where(
      and(
        inArray(adminJob.type, [...EXTENSION_WORKFLOW_JOB_TYPES]),
        adminJobStatusIn(adminJob.status, ACTIVE_JOB_STATUSES),
        or(
          recovering,
          sql`coalesce(${adminJob.result}->'observation'->>'reason', '') <> 'recovery_required'`,
        ),
      ),
    );
  let active = false;
  for (const job of jobs) {
    const { type, payload } = job;
    const value = (payload ?? {}) as { id?: unknown; manifest?: { id?: unknown } };
    const target = type === "extension.install" ? value.manifest?.id : value.id;
    if (job.recovering && (action === "install" || action === "update" || !target || target === id))
      throw new HostExtensionRefusal("recovery");
    if (target === id) active = true;
  }
  const [row] = await tx
    .select({ installationKind: installedExtension.installationKind })
    .from(installedExtension)
    .where(eq(installedExtension.id, id))
    .limit(1);
  return { active, installationKind: row?.installationKind ?? null };
}

export async function lockExtension(tx: Pick<typeof db, "execute">, id: string) {
  await tx.execute(sql`select set_config('lock_timeout', ${ADMISSION_LOCK_TIMEOUT}, true)`);
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`extension-admission:${id}`},0))`,
  );
}
