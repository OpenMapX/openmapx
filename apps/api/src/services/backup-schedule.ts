/**
 * When the daily backup runs and which active jobs hold it back. Times are
 * UTC: the instance has no time-zone setting, and UTC slots do not move twice
 * a year.
 */
import { createHash } from "node:crypto";

export const DEFAULT_SLOT_UTC = { hour: 4, minute: 0 };

const DAY_MS = 86_400_000;
const SCHEDULE_TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

interface ScheduleInput {
  now: Date;
  scheduleEnabled: boolean;
  scheduleTime: string;
  instanceId: string | null;
}

/** The instance's fixed offset from the default slot, 0 to 59 minutes, so instances sharing a provider spread out. */
export function slotOffsetMinutes(instanceId: string): number {
  return (
    Number.parseInt(createHash("sha256").update(instanceId).digest("hex").slice(0, 8), 16) % 60
  );
}

/**
 * The slot's minute of the UTC day: `scheduleTime` when it is set, otherwise
 * the default slot plus the instance's offset. A value the setting would not
 * accept falls back to the default slot, so a bad value still backs up.
 */
function slotMinuteOfDay(scheduleTime: string, instanceId: string | null): number {
  const match = SCHEDULE_TIME.exec(scheduleTime);
  if (match) return Number(match[1]) * 60 + Number(match[2]);
  return (
    DEFAULT_SLOT_UTC.hour * 60 +
    DEFAULT_SLOT_UTC.minute +
    (instanceId === null ? 0 : slotOffsetMinutes(instanceId))
  );
}

function slotOfDay(input: ScheduleInput): Date | null {
  if (!input.scheduleEnabled) return null;
  const midnight = Date.UTC(
    input.now.getUTCFullYear(),
    input.now.getUTCMonth(),
    input.now.getUTCDate(),
  );
  return new Date(midnight + slotMinuteOfDay(input.scheduleTime, input.instanceId) * 60_000);
}

/** The most recent slot not later than `now`, or null when the schedule is off. */
export function mostRecentSlot(input: ScheduleInput): Date | null {
  const today = slotOfDay(input);
  if (today === null) return null;
  return today.getTime() <= input.now.getTime() ? today : new Date(today.getTime() - DAY_MS);
}

/** The first slot later than `now`, or null when the schedule is off. */
export function nextSlot(input: ScheduleInput): Date | null {
  const today = slotOfDay(input);
  if (today === null) return null;
  return today.getTime() > input.now.getTime() ? today : new Date(today.getTime() + DAY_MS);
}

export const BACKUP_TICK_WAIT_JOB_TYPES = [
  "system.update",
  "system.converge",
  "system.revert",
  "platform.apply",
  "extension.install",
  "extension.remove",
  "backup.operation.run",
] as const;

function isUpdateCheck(job: { type: string; payload: unknown }): boolean {
  if (job.type !== "system.update") return false;
  const payload = job.payload;
  return (
    typeof payload === "object" &&
    payload !== null &&
    (payload as { operation?: unknown }).operation === "check"
  );
}

/** Whether an active job holds back the scheduled run: its type is in BACKUP_TICK_WAIT_JOB_TYPES, except a `system.update` with `operation: "check"`, which `updateActive` ignores too. */
export function tickWaitsFor(job: { type: string; payload: unknown }): boolean {
  return (
    (BACKUP_TICK_WAIT_JOB_TYPES as readonly string[]).includes(job.type) && !isUpdateCheck(job)
  );
}

/**
 * The one check for "an update is active": a queued or running `system.update` whose operation is not
 * `check`, `system.converge` or `system.revert`, or `release.status` reporting an open update. An unreadable status
 * (`releaseOpen: null`) counts as active.
 */
export function updateActive(input: {
  activeJobs: ReadonlyArray<{ type: string; payload: unknown }>;
  releaseOpen: boolean | null;
}): boolean {
  if (input.releaseOpen !== false) return true;
  return input.activeJobs.some(
    (job) =>
      (job.type === "system.update" && !isUpdateCheck(job)) ||
      job.type === "system.converge" ||
      job.type === "system.revert",
  );
}
