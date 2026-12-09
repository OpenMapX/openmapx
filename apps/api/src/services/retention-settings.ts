import type { db } from "../db";
import { readBackupRetentionDays } from "./backup-status";
import { resolveSetting, resolveSettingValues } from "./settings";

/** The retention periods the privacy page states, each a setting in days. */
export type RetentionPeriod = "serverLog" | "privacyCase" | "auditLog" | "adminJob" | "backup";

const RETENTION_SETTINGS: Record<Exclude<RetentionPeriod, "backup">, string> = {
  serverLog: "retention.serverLogDays",
  privacyCase: "retention.privacyCaseDays",
  auditLog: "retention.auditLogDays",
  adminJob: "retention.adminJobDays",
};

/**
 * Every retention period in days, as the settings resolve them now. The
 * backup period is the one the operations agent applies (an adopted platform
 * value overrides the host default), not the `retention.backupDays` setting
 * alone. Resolve it before opening a transaction: it may wait for the agent.
 */
export async function retentionPeriods(
  options: { database?: typeof db | null } = {},
): Promise<Record<RetentionPeriod, number>> {
  const periods = Object.keys(RETENTION_SETTINGS) as Exclude<RetentionPeriod, "backup">[];
  const [values, backup] = await Promise.all([
    resolveSettingValues(
      periods.map((period) => RETENTION_SETTINGS[period]),
      options,
    ),
    readBackupRetentionDays(options),
  ]);
  return {
    ...Object.fromEntries(
      periods.map((period) => [period, values[RETENTION_SETTINGS[period]] as number]),
    ),
    backup: backup.days,
  } as Record<RetentionPeriod, number>;
}

/** One retention period in days; the backup period as {@link retentionPeriods} states it. */
export async function retentionDays(
  period: RetentionPeriod,
  options: { database?: typeof db | null } = {},
): Promise<number> {
  if (period === "backup") return (await readBackupRetentionDays(options)).days;
  return (await resolveSetting(RETENTION_SETTINGS[period], options)) as number;
}
