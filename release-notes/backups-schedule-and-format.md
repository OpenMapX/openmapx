---
impacts: [breaking, migration]
---

## What changes

OpenMapX takes an instance backup every day. By default it starts at a time
between 04:00 and 04:59 UTC that is fixed for each instance, and **System →
Backups** shows the schedule, the backup storage, the last run and prune, and a
running backup job. Five settings control it, each also an environment
variable that always wins:

- `backups.scheduleEnabled` / `BACKUPS_SCHEDULE_ENABLED`, default `true`;
- `backups.scheduleTime` / `BACKUPS_SCHEDULE_TIME`, `HH:MM` in UTC, default
  blank (the instance's own time);
- `backups.keepLocal` / `BACKUPS_KEEP_LOCAL`, default `3`;
- `backups.keepOffHost` / `BACKUPS_KEEP_OFF_HOST`, default `14`, and
  `backups.verifyWeekly` / `BACKUPS_VERIFY_WEEKLY`, default `true`, which this
  release stores but does not use yet.

Inside the `RETENTION_BACKUP_DAYS` ceiling, local backups are also deleted by
count: scheduled backups beyond `backups.keepLocal`, backups before an update
beyond the newest 2, backups before an extension update beyond the newest 2 of
each extension. Manual backups are deleted only when they expire. Attention
items report a failed scheduled backup, a failed backup operation, no recent
backup, a newest backup about to expire and a prune that could not delete
everything. The scheduled prune removes the leftovers of an interrupted import
and reports the entries it could not handle instead of stopping at the first.

Manifest format 1 replaces the previous backup layout (see the note on the
backup format). An instance backup now also holds a recovery kit, with
`infra/docker/.env`, the secrets key, the erasure journal key, the offline
package principal key, the erasure journal, the applied platform configuration
and the instance id, and the operations agent's extension state, with the
extension records, the community repositories with their approved grants and
the installed integrations' files. A local backup is therefore as sensitive as
the host. `openmapx backup restore` does not write either of them back.

Backups leave out Redis, which holds only caches, and the rows of sessions,
their assurance records, verification tokens, the OAuth tokens OpenMapX issued
and its JWT signing keys. **A restore of the OpenMapX database, including
`openmapx update revert`, signs every user out.** The tokens of linked sign-in
providers stay in the dump, encrypted with `BETTER_AUTH_SECRET`, which the
recovery kit's `.env` holds.

A backup stops the services whose volumes it archives one at a time. It
refuses before stopping anything when the store already holds 512 backups,
when free space would fall below the critical reserve, when a recovery kit
file cannot be read, or when an installed extension's version cannot be
recorded. While a backup runs, diagnostics and the update check stay available;
other host changes are refused with a 409 that names the backup job. A restore
runs per service, restoring a service's database and its volumes together. The
backup list cannot be shown while the operations agent is unavailable.

The extension update's backup now holds only the OpenMapX database and the
backup-enabled volumes of that extension's services. The privacy page and the
access report state the backup retention the operations agent applies,
including a value an administrator adopted in the admin UI.

On the command line, `openmapx backup verify <name>` checks a backup's files
against its manifest and records the result. `backup list` shows each backup's
name, creation time, purpose, scope, size and recorded checks, then corrupt
entries with their reason and import leftovers; `backup list --json` prints the
same for scripts. `backup prune` exits with status 1 when it could not prune an
entry. Every `backup` command except `list` and `backup verify --restore-test`
holds the backup-store lock. `backup verify <name> --restore-test` loads the
backup's platform database dump into a throwaway PostgreSQL container under its
own restore-test lock, which `openmapx control status` lists and
`openmapx control clear --lock restore-test` removes. Plain SQL dumps
(`.sql.gz`) can no longer be restored.

The migration baseline changed: a privacy request's acting session id no
longer has a foreign key to the session table, the database accepts the five
`backups.*` settings, a unique index keeps a scheduled backup from running
beside an update, and another admits one backup copy or backup verification at
a time. A scheduled backup runs beside a copy or a verification.

## Who is affected

Every development installation and database, operators who create or restore
backups, and scripts that read `openmapx backup list`. No released installation
exists.

## Required action

Recreate existing databases with a fresh setup from the new baseline. Backups
written by earlier development builds are refused with "Unsupported backup
format in …: the backup was written before backup format 1"; take a new backup
after the fresh setup. When the store reaches 512 backups, delete backups you
no longer need or lower `backups.keepLocal`, since count retention never
removes manual backups. Protect `infra/docker/backups/` and every copy of it
like the host's secrets.
