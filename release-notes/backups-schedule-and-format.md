---
impacts: [breaking, migration]
---

## What changes

OpenMapX takes an instance backup every day. The default time is fixed for each instance between 04:00 and 04:59 UTC. **System → Backups** shows the schedule, storage, last run and prune, and running jobs. The host operator sets the [schedule, copy limits and weekly tests](https://docs.openmapx.org/administration/backup-and-restore/#scheduled-backups) in `infra/docker/.env`.

Within the age limit, the local store keeps up to `BACKUPS_KEEP_LOCAL` scheduled backups, the newest two backups before an update and the newest two before extension updates for each extension. Manual backups are deleted only when they expire. Attention items report a failed scheduled backup, a failed backup operation, no recent backup, a newest backup about to expire and a prune that could not delete everything. The scheduled prune removes the leftovers of an interrupted import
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
backup-enabled volumes of that extension's services. The privacy page and the access report show the maximum backup age the operations agent applies. If the agent cannot confirm it, they use the API's configured host limit.

On the command line, `openmapx backup verify <name>` checks a backup's files
against its manifest and records the result. `backup list` shows each backup's
name, creation time, purpose, scope, size and recorded checks, then corrupt
entries with their reason and import leftovers; `backup list --json` prints the
same for scripts. `backup prune` exits with status 1 when it could not prune an
entry. `backup` commands hold the backup-store lock for their whole run,
except `list`, `verify --restore-test` (which holds the restore-test lock
instead), `replay-erasures` and `restore-instance` (which holds it only while
it restores the data). Plain SQL dumps (`.sql.gz`) can no longer be restored.

A privacy request's acting session ID no longer has a foreign key to the session table. A unique index keeps a scheduled backup from running beside an update. The database no longer accepts the five `backups.*` settings.

## Who is affected

Every development installation and database, operators who create or restore
backups, and scripts that read `openmapx backup list`. No released installation
exists.

## Required action

Install beta from scratch with an empty database and new instance storage. There is no upgrade or data migration path from pre-beta, including through backup and restore. Take a new backup after setup. When the store reaches 512 backups, delete backups you no longer need or lower `BACKUPS_KEEP_LOCAL`. Count retention never removes manual backups. Protect `infra/docker/backups/` and every copy of it like the host's secrets.
