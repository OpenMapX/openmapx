/**
 * The version of the backup manifest format (`manifest.json` in each backup
 * directory). Every reader of a backup manifest refuses another value.
 *
 * This module imports nothing, so the ops contract can use it.
 */
export const BACKUP_FORMAT_VERSION = 1;

/**
 * The name a backup takes when none is given: the time in ISO form, UTC, with
 * `:` written as `-` and no milliseconds, such as `2026-12-01T04-23-00Z`.
 */
export function defaultBackupName(now: Date = new Date()): string {
  return now
    .toISOString()
    .replace(/:/g, "-")
    .replace(/\.\d{3}/, "");
}
