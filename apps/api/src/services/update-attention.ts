/**
 * The attention items of the update, derived on every run of the update check
 * from `release.status`, the check's own record, the newest converge job and
 * the update jobs the runner could not observe. {@link planUpdateAttention}
 * decides from that state alone; {@link applyUpdateAttention} writes the plan.
 * Every item has `source: "updates"`; titles and details are stored English
 * server text, built from bounded, sanitized values only.
 */
import { createHash } from "node:crypto";
import type { AttentionAction, AttentionInput } from "@openmapx/core/api-contracts";
import { COMPONENT_ID_PATTERN } from "@openmapx/core/component-id";
import type { ReceivedOpsResultFor, ReleaseRootHoldReason } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { z } from "zod";
import { sanitizeLogString } from "../utils/safe-log-fields";
import { listAttentionKeys, raiseAttention, resolveAttention } from "./attention";
import type { ReleaseStatus, ReleaseStatusUnavailable } from "./release-status";
import { releaseOutcomeBanner } from "./update-banners";

const SOURCE = "updates";
const UPDATES_ACTION: AttentionAction = { label: "Open Updates", href: "/admin/system/updates" };
const SERVICES_ACTION: AttentionAction = {
  label: "Open Services",
  href: "/admin/system/services",
};
const CHECK_FAILING_AFTER_MS = 7 * 86_400_000;
/**
 * How old the latest attempt may be and still speak for the check. A running
 * check normally attempts at most a day and an hour after the last attempt.
 * A longer gap can mean a pause or a maintenance job blocking a new attempt.
 */
const CHECK_ATTEMPT_CURRENT_MS = 26 * 3_600_000;
/**
 * How long after the helper wrote `committed` the data links may stay
 * unrecorded before they count as owed: enough for the maintenance to settle
 * and apply them in their ten-minute budget. It never delays a recorded
 * failure, which raises at once.
 */
const LINKS_SETTLE_GRACE_MS = 30 * 60_000;
const NOTE_REASON = /^[a-z0-9][a-z0-9-]{0,63}$/;
const CONVERGE_NOTE_REASONS = {
  "no-container": true,
  stopped: true,
  paused: true,
  "state-unknown": true,
  "not-running": true,
  unread: true,
  coordinator: true,
} satisfies Record<services.ConvergeNoteReason, true>;
const CONVERGE_COMMAND =
  "Run **Apply** on the Updates page, or `openmapx system converge` on the host";

export const UPDATE_ATTENTION_KEYS = {
  availablePrefix: "platform-update-available:",
  checkFailing: "platform-update-check-failing",
  failed: "platform-update-failed",
  rolledBack: "platform-update-rolled-back",
  partial: "platform-update-partial",
  recovery: "platform-update-recovery",
  unreadable: "platform-update-unreadable",
  linksOwed: "platform-update-links-owed",
  rootHeldPrefix: "platform-update-root-held:",
  convergeFailed: "platform-converge-failed",
  convergeIncomplete: "platform-converge-incomplete",
  engineHoldPrefix: "engine-data-format:",
} as const;
const K = UPDATE_ATTENTION_KEYS;

export type RecoveryJobType = "system.update" | "system.converge" | "system.revert";

/** A note of the newest converge on a service it did not recreate; `reason` as the job wrote it. */
export interface UpdateConvergeNote {
  id: string;
  reason: string;
}

/** The newest `system.converge` job that succeeded or failed. */
export interface LastConverge {
  jobId: string;
  failed: boolean;
  /** What became of the owed data links, as the job's output reports it; null when it reports none. */
  links: "unchanged" | "applied" | "failed" | "unknown" | null;
  /** The services it left for a later converge or alone (`deferred` and `leftAlone`). */
  notes: UpdateConvergeNote[];
}

const convergeNoteSchema = z.object({
  id: z.string().regex(COMPONENT_ID_PATTERN),
  reason: z.string().min(1).max(64),
});
const notesField = z.array(z.unknown()).max(256).optional().catch(undefined);
const convergeOutputSchema = z.object({
  links: z.enum(["unchanged", "applied", "failed", "unknown"]).optional().catch(undefined),
  deferred: notesField,
  leftAlone: notesField,
});

/**
 * A converge job's row as {@link LastConverge}: an output field that does not
 * parse reads as absent, and a note that does not parse is left out.
 */
export function lastConvergeFromJob(job: {
  id: string;
  status: string;
  result: unknown;
}): LastConverge {
  const parsed = convergeOutputSchema.safeParse(job.result ?? {});
  const output = parsed.success ? parsed.data : {};
  const notes = [...(output.deferred ?? []), ...(output.leftAlone ?? [])].flatMap((entry) => {
    const note = convergeNoteSchema.safeParse(entry);
    return note.success ? [note.data] : [];
  });
  return { jobId: job.id, failed: job.status === "failed", links: output.links ?? null, notes };
}

export interface UpdateAttentionInput {
  /**
   * The agent's `release.status`. `unreadable` when the agent refused it with
   * `recovery_required` because it cannot read the update's state (its files,
   * or whether an update helper runs); without it, the agent could not be asked.
   */
  status: ReleaseStatus | ReleaseStatusUnavailable;
  /** Null when this run did not check. */
  inspection: ReceivedOpsResultFor<"release.inspect"> | null;
  check: {
    /** When the check last asked the registry; overwritten by every attempt. */
    lastAttemptAt: Date | null;
    lastSuccessAt: Date | null;
    /** The last attempt's recorded error, bounded and sanitized; null after a success. */
    lastError: string | null;
    /** When the instance was set up, as its first account's creation; null before one exists. */
    installedAt: Date | null;
    lastReportedUpdateId: string | null;
    /** `updates.automaticCheck`: without it no check runs, so none can fail. */
    automaticCheck: boolean;
  };
  /** Running update, converge and revert jobs whose observation is `recovery_required`. */
  recoveryJobs: Array<{ id: string; type: RecoveryJobType }>;
  /**
   * The newest converge job left in Activity; null when there is none, also
   * once activity retention pruned it, so the converge items it raised stay
   * until a converge succeeds.
   */
  lastConverge: LastConverge | null;
  now: Date;
}

export interface UpdateAttentionPlan {
  raise: AttentionInput[];
  resolve: string[];
  /** Prefixes whose stored items are resolved, except the ones this plan raises. */
  resolvePrefix: string[];
  /** The update whose outcome is now reported, to store as `last_reported_update_id`. */
  reportedUpdateId: string | null;
}

const TERMINAL_OUTCOMES = new Set(["committed", "contained", "rolled_back", "reverted"]);

const ROOT_HOLD_TEXT: Record<ReleaseRootHoldReason, string> = {
  attempts_unreadable: "The update's attempt files cannot be read.",
  row_unreadable: "The operation's own record cannot be read.",
  maintenance_unreadable: "The update's maintenance record cannot be read.",
};

const RECOVERY_JOB_TITLE: Record<RecoveryJobType, string> = {
  "system.update": "The outcome of an update job is unknown",
  "system.converge": "The outcome of applying the configuration is unknown",
  "system.revert": "The outcome of the update's revert is unknown",
};

function item(
  key: string,
  severity: AttentionInput["severity"],
  title: string,
  detail: string | null,
  extra: Partial<Pick<AttentionInput, "clearance" | "occurrenceRef" | "action" | "params">> = {},
): AttentionInput {
  return {
    key,
    severity,
    source: SOURCE,
    code: key.split(":", 1)[0],
    params: extra.params ?? {},
    title,
    ...(detail ? { detail } : {}),
    action: extra.action ?? UPDATES_ACTION,
    clearance: extra.clearance ?? "condition",
    ...(extra.occurrenceRef ? { occurrenceRef: extra.occurrenceRef } : {}),
  };
}

function shortDigest(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

function noteLine(note: UpdateConvergeNote): string {
  const text = Object.hasOwn(CONVERGE_NOTE_REASONS, note.reason)
    ? services.convergeNoteText(note.reason as services.ConvergeNoteReason)
    : NOTE_REASON.test(note.reason)
      ? note.reason
      : "not recreated";
  return `${note.id}: ${text}`;
}

function availableItem(inspection: ReceivedOpsResultFor<"release.inspect">): AttentionInput | null {
  const { relation, availableDigest } = inspection;
  if ((relation !== "newer" && relation !== "rebuild") || !availableDigest) return null;
  const security = inspection.availableImpacts?.includes("security") ?? false;
  const version = inspection.availableVersion ?? inspection.availableReleaseId;
  return item(
    `${K.availablePrefix}${availableDigest}`,
    security ? "warning" : "info",
    version ? `OpenMapX ${version} is available` : "A new OpenMapX release is available",
    security
      ? "It includes security fixes. Open Updates to read its release notes and apply it."
      : "Open Updates to read its release notes and apply it.",
    { params: { kind: version ? "version" : "release", version: version ?? "" } },
  );
}

/**
 * Check-failing: the automatic check is on, its latest attempt is current and
 * failed, and seven days have passed since the last success, or since the
 * instance was set up for a check that never succeeded.
 */
function checkItems(input: UpdateAttentionInput, plan: UpdateAttentionPlan): void {
  const { lastAttemptAt, lastSuccessAt, lastError, installedAt, automaticCheck } = input.check;
  const now = input.now.getTime();
  const since = lastSuccessAt ?? installedAt;
  const failing =
    automaticCheck &&
    lastAttemptAt !== null &&
    lastError !== null &&
    since !== null &&
    now - since.getTime() > CHECK_FAILING_AFTER_MS;
  if (!failing) {
    plan.resolve.push(K.checkFailing);
    return;
  }
  // A skipped check is no new evidence. Keep an existing warning without
  // raising an old failure when automatic checks are switched back on.
  if (now - lastAttemptAt.getTime() > CHECK_ATTEMPT_CURRENT_MS) return;
  plan.raise.push(
    item(
      K.checkFailing,
      "info",
      "The update check has not succeeded for 7 days",
      `The last attempt failed: ${lastError} New releases are not found until a check succeeds; **Check now** on the Updates page tries again.`,
    ),
  );
}

/** Whether the newest converge failed, or could not say what became of the owed links. */
function convergeFailure(
  status: ReleaseStatus,
  converge: LastConverge | null,
): AttentionInput | null {
  const to = status.update?.to.releaseId;
  if (converge?.failed)
    return item(
      K.convergeFailed,
      "warning",
      "Applying the configuration failed",
      `The last converge did not complete; its log in Activity says why. ${CONVERGE_COMMAND} to try again.`,
      { occurrenceRef: converge.jobId },
    );
  if (status.hardlinks === "failed")
    return item(
      K.convergeFailed,
      "warning",
      "Applying the configuration failed",
      `The data links of the update${to ? ` to ${to}` : ""} could not be applied. ${CONVERGE_COMMAND} to apply them.`,
      status.update ? { occurrenceRef: status.update.updateId } : {},
    );
  if (converge && (converge.links === "failed" || converge.links === "unknown"))
    return item(
      K.convergeFailed,
      "warning",
      "Applying the configuration failed",
      `The last converge could not tell whether the newest update's data links were applied. ${CONVERGE_COMMAND} to try again.`,
      { occurrenceRef: converge.jobId },
    );
  return null;
}

/**
 * Whether the newest update's data links are owed although nothing failed:
 * none recorded long after an outcome that committed, as a host finish of a
 * partial or unknown update leaves them.
 */
function linksOwed(status: ReleaseStatus, now: Date): boolean {
  if (!status.update || status.open || status.hardlinks !== null) return false;
  const progress = status.progress;
  return (
    progress?.outcome === "committed" &&
    now.getTime() - Date.parse(progress.updatedAt) > LINKS_SETTLE_GRACE_MS
  );
}

/** See {@link UpdateAttentionInput}; pure. */
export function planUpdateAttention(input: UpdateAttentionInput): UpdateAttentionPlan {
  const plan: UpdateAttentionPlan = {
    raise: [],
    resolve: [],
    resolvePrefix: [],
    reportedUpdateId: input.check.lastReportedUpdateId,
  };
  const { status } = input;
  // The check's own items need nothing from the agent's update state.
  if (input.inspection) {
    const available = availableItem(input.inspection);
    if (available) plan.raise.push(available);
    plan.resolvePrefix.push(K.availablePrefix);
  }
  checkItems(input, plan);

  // An agent that does not answer changes nothing else: no item is resolved by absence.
  if ("unavailable" in status) {
    if (status.unreadable)
      plan.raise.push(
        item(
          K.unreadable,
          "critical",
          "The update's state cannot be read",
          "The operations agent cannot read the update's state (its files, or whether an update helper runs), so it refuses updates and configuration changes until it can. Run `openmapx update status` on the host.",
        ),
      );
    return plan;
  }
  plan.resolve.push(K.unreadable);

  const { update, open } = status;
  const progress =
    status.progress && update && status.progress.updateId === update.updateId
      ? status.progress
      : null;
  const outcome = progress?.outcome ?? null;
  const banner = (value: NonNullable<typeof outcome>) =>
    update
      ? releaseOutcomeBanner({
          outcome: value,
          fromRelease: update.from.releaseId,
          toRelease: update.to.releaseId,
          failedService: progress?.failedService ?? null,
          reason: progress?.message ? sanitizeLogString(progress.message) : null,
          backupName: update.backupId,
          backupCreatedAt: null,
        })
      : null;
  const to = update?.to.releaseId ?? "";
  const firstReport =
    update !== null &&
    outcome !== null &&
    TERMINAL_OUTCOMES.has(outcome) &&
    update.updateId !== input.check.lastReportedUpdateId;
  if (update && firstReport) {
    plan.reportedUpdateId = update.updateId;
    if (outcome === "contained")
      plan.raise.push(
        item(K.failed, "warning", `The update to ${to} did not change anything`, banner(outcome), {
          clearance: "acknowledge",
          params: { to },
          occurrenceRef: update.updateId,
        }),
      );
    if (outcome === "rolled_back")
      plan.raise.push(
        item(K.rolledBack, "warning", `The update to ${to} was rolled back`, banner(outcome), {
          clearance: "acknowledge",
          params: { to },
          occurrenceRef: update.updateId,
        }),
      );
    if (outcome === "committed" && !plan.resolvePrefix.includes(K.availablePrefix))
      plan.resolvePrefix.push(K.availablePrefix);
  }
  if (outcome === "committed") plan.resolve.push(K.failed, K.rolledBack);

  if (update && outcome === "partial")
    plan.raise.push(
      item(
        K.partial,
        "critical",
        `The update to ${to} stopped after the database migration`,
        banner(outcome),
        { occurrenceRef: update.updateId, params: { to } },
      ),
    );
  else if (!update || outcome === "committed" || outcome === "reverted")
    plan.resolve.push(K.partial);

  if (update && open && outcome !== "partial")
    plan.raise.push(
      item(
        K.recovery,
        "critical",
        `The outcome of the update to ${to} is unknown`,
        banner("unknown"),
        { occurrenceRef: update.updateId, params: { kind: "release", to } },
      ),
    );
  else if (input.recoveryJobs.length > 0) {
    const job = input.recoveryJobs[0];
    if (job)
      plan.raise.push(
        item(
          K.recovery,
          "critical",
          RECOVERY_JOB_TITLE[job.type],
          "The job lost track of what the operations agent did. Run `openmapx update status` and `openmapx control status` on the host to see what it left behind.",
          { occurrenceRef: job.id, params: { kind: job.type.slice("system.".length) } },
        ),
      );
  } else if (!open) plan.resolve.push(K.recovery);

  const failure = convergeFailure(status, input.lastConverge);
  // The converge items resolve only on a converge that succeeded, never because
  // retention removed the job that raised them.
  if (failure) plan.raise.push(failure);
  else if (input.lastConverge) plan.resolve.push(K.convergeFailed);

  if (update && linksOwed(status, input.now))
    plan.raise.push(
      item(
        K.linksOwed,
        "warning",
        `The data links of the update to ${to} are not applied`,
        `${CONVERGE_COMMAND} to apply them.`,
        { occurrenceRef: update.updateId, params: { to } },
      ),
    );
  else plan.resolve.push(K.linksOwed);

  const notes = input.lastConverge?.notes ?? [];
  if (input.lastConverge && notes.length > 0)
    plan.raise.push(
      item(
        K.convergeIncomplete,
        "info",
        "Applying the configuration left some services as they were",
        notes.map(noteLine).join("\n"),
        { occurrenceRef: input.lastConverge.jobId },
      ),
    );
  else if (input.lastConverge && !input.lastConverge.failed)
    plan.resolve.push(K.convergeIncomplete);

  for (const hold of status.heldRoots ?? [])
    plan.raise.push(
      item(
        `${K.rootHeldPrefix}${hold.leaseId}`,
        "warning",
        "An update's finish or revert cannot settle",
        `${ROOT_HOLD_TEXT[hold.reason]} The operations agent keeps its lease held, so updates and configuration changes are refused as busy until it settles. Run \`openmapx control status\` on the host to see it.`,
        { occurrenceRef: hold.reason },
      ),
    );
  plan.resolvePrefix.push(K.rootHeldPrefix);

  for (const hold of status.engineHolds ?? []) {
    const found = hold.foundMajors.join(" and ");
    plan.raise.push(
      item(
        `${K.engineHoldPrefix}${hold.serviceId}`,
        "warning",
        `${hold.serviceId} stays on PostgreSQL ${found} because its data is from that version`,
        `It keeps running ${hold.heldImage}; the release brings PostgreSQL ${hold.imageMajor}. Its data is not moved to the new version automatically, so the service stays on the older image until its volume holds a PostgreSQL ${hold.imageMajor} cluster.`,
        {
          action: SERVICES_ACTION,
          params: { serviceId: hold.serviceId, versions: hold.foundMajors.join(", ") },
          occurrenceRef: shortDigest(
            JSON.stringify([hold.imageMajor, hold.foundMajors, hold.heldImage]),
          ),
        },
      ),
    );
  }
  plan.resolvePrefix.push(K.engineHoldPrefix);
  return plan;
}

/**
 * Writes a plan: its resolutions, then the stored items of each prefix it does
 * not raise again, then its raises, so a raised item survives its own prefix.
 * `raiseAttention` runs on its own connection, so nothing here is one
 * transaction; the caller stores `reportedUpdateId` only after this returns.
 */
export async function applyUpdateAttention(plan: UpdateAttentionPlan): Promise<void> {
  const raised = new Set(plan.raise.map((entry) => entry.key));
  for (const key of plan.resolve) if (!raised.has(key)) await resolveAttention(key);
  for (const prefix of plan.resolvePrefix)
    for (const key of await listAttentionKeys(prefix))
      if (!raised.has(key)) await resolveAttention(key);
  for (const entry of plan.raise) await raiseAttention(entry);
}
