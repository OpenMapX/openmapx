/**
 * The attention items of the update, derived on every run of the update check
 * from `release.status`, which reads the host's update records, and the
 * check's own record. Only the host operator's `openmapx update` commands
 * apply, finish and revert an update, so the items point to them.
 * {@link planUpdateAttention} decides from that state alone;
 * {@link applyUpdateAttention} writes the plan. Every item has
 * `source: "updates"`; titles and details are stored English server text,
 * built from bounded, sanitized values only.
 */
import { createHash } from "node:crypto";
import type { AttentionAction, AttentionInput } from "@openmapx/core/api-contracts";
import type { ReceivedOpsResultFor, ReleaseRootHoldReason } from "@openmapx/core/ops";
import { sanitizeLogString } from "../utils/safe-log-fields";
import { listAttentionKeys, raiseAttention, resolveAttention } from "./attention";
import type { ReleaseStatus, ReleaseStatusUnavailable } from "./release-status";
import { releaseOutcomeBanner } from "./update-banners";
import { checkOutcome } from "./update-summary";

const SOURCE = "updates";
const UPDATES_ACTION: AttentionAction = { label: "Open Updates", href: "/admin/system/updates" };
const SERVICES_ACTION: AttentionAction = {
  label: "Open Services",
  href: "/admin/system/services",
};
const APPLY_COMMAND =
  "To apply it, run `openmapx update check` on the host, then the `openmapx update apply` command it prints.";
const CHECK_FAILING_AFTER_MS = 7 * 86_400_000;
/**
 * How old the latest attempt may be and still speak for the check. A running
 * check normally attempts at most a day and an hour after the last attempt.
 * A longer gap can mean a pause or a maintenance job blocking a new attempt.
 */
const CHECK_ATTEMPT_CURRENT_MS = 26 * 3_600_000;

export const UPDATE_ATTENTION_KEYS = {
  availablePrefix: "platform-update-available:",
  checkFailing: "platform-update-check-failing",
  failed: "platform-update-failed",
  rolledBack: "platform-update-rolled-back",
  partial: "platform-update-partial",
  recovery: "platform-update-recovery",
  hostHeld: "platform-update-host-held",
  unreadable: "platform-update-unreadable",
  rootHeldPrefix: "platform-update-root-held:",
  engineHoldPrefix: "engine-data-format:",
} as const;
const K = UPDATE_ATTENTION_KEYS;

export interface UpdateAttentionInput {
  /**
   * Status from the mounted update records.
   */
  status: ReleaseStatus | ReleaseStatusUnavailable;
  /** Null when this run did not check. */
  inspection: ReceivedOpsResultFor<"release.inspect"> | null;
  check: {
    /** When the check last asked the registry; overwritten by every attempt. */
    lastAttemptAt: Date | null;
    lastSuccessAt: Date | null;
    /** The last attempt's recorded error, bounded and sanitized; null after a success or while awaiting a result. */
    lastError: string | null;
    /** When the instance was set up, as its first account's creation; null before one exists. */
    installedAt: Date | null;
    lastReportedUpdateId: string | null;
    /** `updates.automaticCheck`: without it no check runs, so none can fail. */
    automaticCheck: boolean;
  };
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

function availableItem(inspection: ReceivedOpsResultFor<"release.inspect">): AttentionInput | null {
  const { relation, availableDigest } = inspection;
  if ((relation !== "newer" && relation !== "rebuild") || !availableDigest) return null;
  const security = inspection.availableImpacts?.includes("security") ?? false;
  const version = inspection.availableVersion ?? inspection.availableReleaseId;
  return item(
    `${K.availablePrefix}${availableDigest}`,
    security ? "warning" : "info",
    version ? `OpenMapX ${version} is available` : "A new OpenMapX release is available",
    `${security ? "It includes security fixes. " : ""}Open Updates to read its release notes. ${APPLY_COMMAND}`,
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
  const outcome = lastAttemptAt && checkOutcome(input.check, lastAttemptAt, now);
  if (automaticCheck && outcome === "checking") return;
  const since = lastSuccessAt ?? installedAt;
  const failing =
    automaticCheck &&
    lastAttemptAt !== null &&
    outcome === "failed" &&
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
      `The last attempt failed: ${lastError ?? "The host did not record a result."} New releases are not found until a check succeeds; run openmapx update check on the host to try again.`,
    ),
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
  // The check's own items need nothing from the mounted update records.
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
          "The API cannot read the host update records. Until it can, service and configuration changes are refused. Run `openmapx update status` on the host.",
        ),
      );
    return plan;
  }
  plan.resolve.push(K.unreadable);

  const { update, open } = status;
  const running = status.hostAttempt === "running";
  const unverified = status.hostAttempt === "unverified";
  const heldAfterClose = !open && (status.hostAttempt === "stopped" || unverified);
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
          revertRequired: status.revertRequired === true,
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

  // A transient Docker inspection failure cannot establish or clear an interruption.
  if (update && !running && !unverified && outcome === "partial")
    plan.raise.push(
      item(
        K.partial,
        "critical",
        `The update to ${to} stopped after the database migration`,
        banner(outcome),
        { occurrenceRef: update.updateId, params: { to } },
      ),
    );
  else if (running || !update || outcome === "committed" || outcome === "reverted")
    plan.resolve.push(K.partial);

  if (update && !running && !unverified && open && outcome !== "partial")
    plan.raise.push(
      item(
        K.recovery,
        "critical",
        `The outcome of the update to ${to} is unknown`,
        banner("unknown"),
        { occurrenceRef: update.updateId, params: { to } },
      ),
    );
  else if (!open || running) plan.resolve.push(K.recovery);

  if (update && heldAfterClose)
    plan.raise.push(
      item(
        K.hostHeld,
        "critical",
        `The update to ${to} still holds the services`,
        unverified
          ? "Data jobs may still be paused. Run `openmapx update status` on the host. Check that the command has stopped before releasing the services."
          : "The update closed, but data jobs may still be paused. Run `openmapx update status` on the host. If no update is open and the launcher has stopped, run `openmapx update finish` to release the services.",
        { occurrenceRef: update.updateId, params: { to } },
      ),
    );
  else plan.resolve.push(K.hostHeld);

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
  if (status.engineHolds !== undefined) plan.resolvePrefix.push(K.engineHoldPrefix);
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
