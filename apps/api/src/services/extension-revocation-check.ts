/**
 * The daily read of the revocation feed and what it means for installed
 * extensions. Only the feed acts on an installed copy: a catalogue's own
 * denial block, the default catalogue's included, refuses installs and updates
 * but never disables what is installed. Nothing is uninstalled or deleted.
 */
import { getIntegration } from "../integration-host";
import { safeErrorClass } from "../utils/safe-log-fields";
import { appLogger } from "./app-logger.js";
import { raiseAttention, resolveAttention } from "./attention";
import { reconcileExtensionState } from "./extension-compatibility";
import { criticalAdvisoryFor, mergeCriticalAdvisories } from "./extension-critical-advisory";
import { readExtensionPolicy } from "./extension-policy";
import { advisoryKey, advisoryText, readRevocations } from "./extension-revocations";
import {
  acknowledgedAdvisoryKeys,
  activeExtensionJobIds,
  serializeExtensionChecks,
} from "./extension-state";
import { listInstalledExtensions } from "./extension-store";
import { jobRunner } from "./job-runner";
import { registerPeriodicTask } from "./scheduler";

export const REVOCATION_CHECK_TASK_NAME = "extensions-revocation-check";

const REVOCATION_CHECK_INTERVAL_MS = 300_000;
const DAY_MS = 86_400_000;
const FIRST_READ_MIN_MS = 30_000;
const FIRST_READ_SPREAD_MS = 600_000;
const DAILY_SPREAD_MS = 3_600_000;
const EXTENSIONS_ACTION = { label: "Open extensions", href: "/admin/extensions" } as const;

function logFailure(message: string, err: unknown): void {
  appLogger.add({
    level: "warn",
    source: "extension-store",
    message,
    time: Date.now(),
    metadata: { errorClass: safeErrorClass(err) },
  });
}

/**
 * How long to wait before the next read. Without a known attempt, or a day
 * after the last one, soon after start, spread over ten minutes so instances
 * that start together do not ask together; otherwise a day after the last
 * attempt, spread over an hour. A time the clock has not reached yet counts
 * as now, so a clock set back cannot hold the read off for longer than a day.
 */
export function nextRevocationCheckDelayMs(input: {
  nowMs: number;
  lastAttemptAtMs: number | null;
  random: () => number;
}): number {
  const { nowMs, random } = input;
  const last = input.lastAttemptAtMs === null ? null : Math.min(input.lastAttemptAtMs, nowMs);
  if (last === null || nowMs - last >= DAY_MS)
    return FIRST_READ_MIN_MS + random() * FIRST_READ_SPREAD_MS;
  return last + DAY_MS - nowMs + random() * DAILY_SPREAD_MS;
}

function boundText(maxVersion: string | undefined): string {
  return maxVersion === undefined
    ? " Affects every version."
    : ` Affects version ${maxVersion} and earlier; update to a later version.`;
}

/**
 * Applies the feed to installed extensions: a withdrawn one gets an item, one
 * a critical advisory covers gets an item and, with remote disable on, a
 * disable job, unless an administrator acknowledged that very advisory and
 * enabled it again. The denials are the feed's stored copy, fresh or stale,
 * so an earlier denial stays in force while the feed cannot be read. When the
 * stored copy cannot be read and no fresh answer replaced it, nothing is
 * changed: no item is raised or cleared and no disable is queued. An extension
 * an uninstall is removing is skipped so no notice is left behind after its
 * row is gone; one another job is changing still gets its attention items,
 * while that job finishes before any disable is queued; one whose only job is
 * a disable likewise gets its items without a second disable. `exceptJobId` is
 * the job that asks, which holds the extension itself.
 */
export async function enforceRevocations(
  options: { only?: string; maxAgeMs?: number; exceptJobId?: string } = {},
): Promise<{ disabled: string[]; flagged: string[]; cleared: string[] }> {
  const { only, maxAgeMs = Number.POSITIVE_INFINITY, exceptJobId } = options;
  return serializeExtensionChecks(async () => {
    const result = { disabled: [] as string[], flagged: [] as string[], cleared: [] as string[] };
    const { document, unverified } = await readRevocations({ maxAgeMs });
    if (unverified) return result;
    const removed = new Map(document.removed);
    const kill = { critical: mergeCriticalAdvisories(document.critical) };
    const { remoteDisable } = await readExtensionPolicy();
    const removing = await activeExtensionJobIds({
      types: ["extension.remove"],
      ...(exceptJobId === undefined ? {} : { exceptJobId }),
    });
    const held = await activeExtensionJobIds({
      types: ["extension.install", "extension.enable", "extension.purge"],
      ...(exceptJobId === undefined ? {} : { exceptJobId }),
    });
    const disabling = await activeExtensionJobIds({
      types: ["extension.disable"],
      ...(exceptJobId === undefined ? {} : { exceptJobId }),
    });
    for (const extension of await listInstalledExtensions()) {
      const { id, name } = extension;
      if (only !== undefined && id !== only) continue;
      if (removing.has(id)) continue;
      const withdrawnKey = `extension-withdrawn:${id}`;
      const advisoryAttentionKey = `extension-advisory:${id}`;
      let flagged = false;

      // The items show a bounded text; which advisory it is, is always decided
      // from the reason as the feed gave it.
      const reason = removed.get(id);
      if (reason !== undefined) {
        flagged = true;
        await raiseAttention({
          key: withdrawnKey,
          severity: "warning",
          source: "extensions",
          code: "extension-withdrawn",
          params: { name },
          title: `${name} was withdrawn from the catalogue`,
          detail: advisoryText(reason),
          action: EXTENSIONS_ACTION,
          occurrenceRef: advisoryKey("removed", id, { reason }),
        });
      } else await resolveAttention(withdrawnKey);

      const advisory = criticalAdvisoryFor(kill, id, extension.installedVersion);
      if (advisory) {
        flagged = true;
        const key = advisoryKey("critical", id, advisory);
        const detail = `${advisoryText(advisory.reason)}${boundText(advisory.maxVersion)}`;
        const pending =
          !extension.enabled &&
          extension.components.some(
            ({ kind, componentId }) =>
              kind === "integration" && getIntegration(componentId)?.loadState === "loaded",
          );
        const pendingText = " Disable is pending. Integration code is still loaded.";
        // Only the advisory the administrator saw is acknowledged: a widened
        // or edited one has another key and is acted on again. The last
        // sentence says what the extension does now, whoever brought that
        // about: why a disabled extension is disabled is not recorded.
        if ((await acknowledgedAdvisoryKeys(id)).has(key)) {
          await raiseAttention({
            key: advisoryAttentionKey,
            severity: "warning",
            source: "extensions",
            code: "extension-advisory",
            params: { name },
            title: `Security advisory for ${name}`,
            detail: extension.enabled
              ? `${detail} Re-enabled by an administrator.`
              : pending
                ? `${detail} An administrator acknowledged this advisory.${pendingText}`
                : `${detail} An administrator acknowledged this advisory; the extension is disabled.`,
            action: EXTENSIONS_ACTION,
            occurrenceRef: `reenabled:${key}`,
          });
        } else {
          let state = "";
          if (!extension.enabled) state = pending ? pendingText : " The extension is disabled.";
          else if (!remoteDisable)
            state =
              " Automatic disabling is turned off (extensions.remoteDisable), so it keeps running until an administrator disables, updates or uninstalls it.";
          await raiseAttention({
            key: advisoryAttentionKey,
            severity: "critical",
            source: "extensions",
            code: "extension-advisory",
            params: { name },
            title: `Security advisory for ${name}`,
            detail: `${detail}${state}`,
            action: EXTENSIONS_ACTION,
            occurrenceRef: key,
          });
          if (remoteDisable && extension.enabled && !disabling.has(id) && !held.has(id)) {
            await jobRunner.enqueue(
              "extension.disable",
              { id, actorId: null, reason: "advisory", advisoryKey: key },
              null,
            );
            result.disabled.push(id);
          }
        }
      } else await resolveAttention(advisoryAttentionKey);

      if (flagged) result.flagged.push(id);
      else result.cleared.push(id);
    }
    return result;
  });
}

async function applyStoredRevocations(): Promise<void> {
  try {
    await enforceRevocations({ maxAgeMs: Number.POSITIVE_INFINITY });
  } catch (err) {
    logFailure("The revocation feed could not be applied to installed extensions", err);
  }
}

/**
 * One daily run: the feed is read when the check is on (the setting turns off
 * only this scheduled request; the reads that are part of an administrator's
 * action stay), then the stored copy is enforced and installed extensions are
 * reconciled with what this release can run. Each part runs on its own.
 */
export async function runRevocationCheck(): Promise<void> {
  try {
    if ((await readExtensionPolicy()).revocationCheck) await readRevocations({ maxAgeMs: 0 });
  } catch (err) {
    logFailure("The revocation feed could not be read", err);
  }
  await enforceAndReconcile();
}

async function enforceAndReconcile(): Promise<void> {
  await applyStoredRevocations();
  try {
    await reconcileExtensionState();
  } catch (err) {
    logFailure("Installed extensions could not be reconciled", err);
  }
}

/**
 * The next wall-clock time at which the revocation check is due, anchored to
 * the later of process start and the latest recorded attempt so the due time
 * stays fixed across ticks and advances by a day after each run.
 */
export function revocationCheckDueAtMs(input: {
  startedAtMs: number;
  lastAttemptAtMs: number | null;
  random: () => number;
}): number {
  const { startedAtMs, lastAttemptAtMs, random } = input;
  const anchor = lastAttemptAtMs === null ? startedAtMs : Math.max(startedAtMs, lastAttemptAtMs);
  return anchor + nextRevocationCheckDelayMs({ nowMs: anchor, lastAttemptAtMs, random });
}

/** The latest known attempt: the stored copy's time, this process's last request, the last run. */
async function lastAttemptAtMs(nowMs: number, lastRunAtMs: number | null): Promise<number | null> {
  const read = await readRevocations({ maxAgeMs: Number.POSITIVE_INFINITY });
  const known = [read.fetchedAtMs, read.lastAttemptAtMs, lastRunAtMs].filter(
    (at): at is number => at !== null && at <= nowMs,
  );
  return known.length > 0 ? Math.max(...known) : null;
}

/** Registers the daily revocation read on the API's periodic task runner. */
export function registerExtensionRevocationCheck(
  options: { nowMs?: () => number; random?: () => number; runCheck?: () => Promise<void> } = {},
): void {
  const nowMs = options.nowMs ?? Date.now;
  const runCheck = options.runCheck ?? runRevocationCheck;
  const startedAtMs = nowMs();
  const spread = (options.random ?? Math.random)();
  const random = () => spread;
  let lastRunAtMs: number | null = null;

  registerPeriodicTask({
    name: REVOCATION_CHECK_TASK_NAME,
    intervalMs: REVOCATION_CHECK_INTERVAL_MS,
    async run() {
      const now = nowMs();
      let lastAttempt = lastRunAtMs;
      try {
        lastAttempt = await lastAttemptAtMs(now, lastRunAtMs);
      } catch (err) {
        logFailure("The time of the last revocation read could not be determined", err);
      }
      if (now < revocationCheckDueAtMs({ startedAtMs, lastAttemptAtMs: lastAttempt, random })) {
        // Browsing can postpone the network request, never enforcement or retries.
        await enforceAndReconcile();
        return;
      }
      lastRunAtMs = now;
      await runCheck();
    },
  });
}
