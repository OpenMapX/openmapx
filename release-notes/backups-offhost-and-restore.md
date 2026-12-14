---
impacts: [breaking, migration]
---

## What changes

**Off-host copies.** The new built-in integration `backup-target-s3`, disabled
by default, copies backups to S3-compatible object storage the operator
chooses. After the scheduled backup the newest instance backup is copied, and
**System → Backups** offers **Copy off-host now**, **Also copy off-host** on
create, deletion on this host, on the target or both, and deletion of all of
this instance's copies on the target. Each copy is a portable file
`<instance id>.<name>.omxbackup.age` with a plaintext sidecar
`<instance id>.<name>.omxbackup.json` written last. The target's retention
uses `RETENTION_BACKUP_DAYS` and `BACKUPS_KEEP_OFF_HOST` (default `14` scheduled
copies), every six hours and after each copy, and touches only objects with
the instance's own id, so instances may share a prefix. OpenMapX checks the bucket before each copy and refuses buckets with Object Lock. Current objects must expire within retention plus one day. Versioned buckets require readable lifecycle rules that expire noncurrent versions within one day without a minimum version count. For unversioned storage that lacks lifecycle checks, verify expiry independently. `http://` endpoints are accepted only for
addresses on a private network or the host. While the target is enabled, the
privacy page names the provider and reports encryption only when confirmed. The
attention items **Copying backups off-host failed**
(`backup-copy-failed:<target id>`) and **Backup downloads and off-host copies are blocked**
(`backup-offhost-unencrypted`) report a failed copy or retention run and a
target without usable host recipients. An API restart, an update or a configuration change can interrupt a copy. The job reports `interrupted by restart`, `interrupted by update` or `interrupted by handoff` and the scheduler tries again later. Deleting a backup during a copy ends the job with `interrupted by deletion`. These interruptions do not raise a failure alert. A copy must finish within 24 hours, after which the bucket rule and the target's retention abort it.

**Encryption.** The operator [sets the public keys on the host](https://docs.openmapx.org/administration/backup-and-restore/#encryption). Downloads, CLI exports and off-host copies require usable keys. Local backups stay unencrypted.

**Moving backups.** **Download backup** streams a backup's portable file. It
needs a sign-in from the last ten minutes and is refused to impersonated
sessions. On the host, `openmapx backup export <name> --out <file>` writes an
encrypted file and holds the backup-store lock throughout, so a scheduled backup
that starts meanwhile fails as busy; `openmapx backup import <file>
[--identity <age key file>]` adds a portable file to the store.

**Restore test.** With `BACKUPS_VERIFY_WEEKLY` on (the default), the [host timer](https://docs.openmapx.org/administration/backup-and-restore/#set-up-the-host-timer) tests the newest instance backup's platform database in a disposable container without network access once per ISO week. **Test restore now** and `openmapx backup verify <name> --restore-test` run the same check on demand. A live `openmapx backup restore` and a test share the restore-test lock. If a command stops unexpectedly, [check the lock holder](https://docs.openmapx.org/administration/backup-and-restore/#if-a-restore-lock-remains) before intervening. Failures raise the critical `backup-verify-failed` item with a reason.

**Restore safety.** A restore now writes a replay marker into the restored
database, and the API, data-manager and the one-off migration of
`openmapx services update` and of updates refuse to start while it is set, with
"This database was restored and the erasure journal has not been replayed. Run
`openmapx backup replay-erasures`." That command finishes the replay, clears
the marker and leaves the API and data-manager stopped. A completed restore is
recorded in the audit log and raises **Restored from backup**. Restores of a
backup taken under another key set are refused with "This backup belongs to
another key set; use restore-instance on a fresh host", as are restores whose
data needs a database role of an extension that is no longer installed, and
restores that would leave the Docker filesystem critically full.

**Rebuild on a new host.** `openmapx backup restore-instance <name>
[--resume] [--yes] [--local-release]` rebuilds an instance on a fresh host
from an imported instance backup, in the backup's release: the recovery kit
(rewriting `UID`, `GID`, `DOCKER_GID` and `OPENMAPX_HOST_DIR` for the new
host), the extension state, the renders, the extension roles, the data and the
start. While its progress file `infra/docker/state/restore-instance.json` is
open, renders and starts refuse with "A restore is in progress; run
`openmapx backup restore-instance <name> --resume`, or reset.", naming the
run's backup in place of `<name>`, and `replay-erasures` refuses too. The
administration guide's "Rebuild on a new host" walks through it.

**New schema.** The migration baseline changed in place:

- the table `backup_target_run` records each target's last retention run, with
  `last_failed_at`;
- the one-row table `restore_replay_pending` holds the replay marker, and
  data-manager's role may read it;
- the unique index `admin_job_active_backup_store_key`, which kept a scheduled
  backup from running beside a backup verification, is replaced by
  `admin_job_active_backup_long_job_key`, which admits one backup copy or
  verification at a time; a scheduled backup runs beside either;
- the audit log accepts the actions `backup.copy`, `backup.verify`,
  `backup.restored` and `backup.download`.

## Who is affected

Every development installation and database, operators who store backups off
the host or restore them, and anyone who scripts restores or starts the API
against a restored database. No released installation exists.

## Required action

Install beta from scratch with an empty database and new instance storage. There is no upgrade or migration path from pre-beta, including through backup and restore.

For off-host copies, [configure encryption and the backup target](https://docs.openmapx.org/administration/backup-and-restore/#off-host-copies-and-encryption). Store the identity and the target's endpoint, region, bucket, prefix and credentials securely away from the host. If erasure replay stops during a same-host restore, keep the API and Data Manager stopped and run `openmapx backup replay-erasures`. For an interrupted rebuild, run `openmapx backup restore-instance <name> --resume` with the original options.
