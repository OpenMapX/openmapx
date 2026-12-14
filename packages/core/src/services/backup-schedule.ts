/** Both Admin and the host use UTC slots so daylight saving cannot shift a backup. */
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

export function validBackupScheduleTime(value: unknown): boolean {
  return typeof value === "string" && (value === "" || SCHEDULE_TIME.test(value));
}

/** The start of the ISO week holding `date`: Monday 00:00 UTC. */
export function isoWeekStart(date: Date): Date {
  const midnight = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  const daysSinceMonday = (new Date(midnight).getUTCDay() + 6) % 7;
  return new Date(midnight - daysSinceMonday * DAY_MS);
}
