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
`<instance id>.<name>.omxbackup[.age]` with a plaintext sidecar
`<instance id>.<name>.omxbackup.json` written last. The target's retention
uses `RETENTION_BACKUP_DAYS` and `backups.keepOffHost` (default `14` scheduled
copies), every six hours and after each copy, and touches only objects with
the instance's own id, so instances may share a prefix. The bucket is checked
before every copy: a bucket with Object Lock is refused, a versioned bucket
(Backblaze B2 reports every bucket as versioned) passes only when its
lifecycle rule also expires noncurrent versions within the retention period
plus one day, and a rule covering the prefix must expire objects within that
time. Storage that does not implement the lifecycle read passes and the page
says the rule could not be checked. `http://` endpoints are accepted only for
addresses on a private network or the host. While the target is enabled, the
privacy page names the provider and says whether copies are encrypted. The
attention items **Copying backups off-host failed**
(`backup-copy-failed:<target id>`) and **Off-host copies are not encrypted**
(`backup-offhost-unencrypted`) report a failed copy or retention run and a
target without recipients. An API restart, an update or a configuration change can interrupt a copy. The job reports `interrupted by restart`, `interrupted by update` or `interrupted by handoff` and the scheduler tries again later. Deleting a backup during a copy ends the job with `interrupted by deletion`. These interruptions do not raise a failure alert. A copy must finish within 24 hours, after which the bucket rule and the target's retention abort it.

**Encryption.** The platform configuration field `backupRecipients`, or
`BACKUP_RECIPIENTS` in `infra/docker/.env`, takes up to eight age public keys
of one kind: post-quantum hybrid (`age1pq1…`, what recent `age-keygen`
releases make) or classic X25519 (`age1…`). Downloads, host exports and
off-host copies are then encrypted to them; local backups stay unencrypted.
The configuration reads any well-formed age key, so a key of a kind this
release cannot encrypt to, or keys of both kinds, fail the copy or download
and never produce a plain file: the backup status reports the encryption as
`unsupported`, **System → Backups** says so, and the copy and the download
refuse with a message that names the cause.

**Moving backups.** **Download backup** streams a backup's portable file. It
needs a sign-in from the last ten minutes and is refused to impersonated
sessions. On the host, `openmapx backup export <name> --out <file>` writes the
same bytes and holds the backup-store lock throughout, so a scheduled backup
that starts meanwhile fails as busy; `openmapx backup import <file>
[--identity <age key file>]` adds a portable file to the store.

**Restore test.** With `backups.verifyWeekly` on (the default), the API tests the newest instance backup's platform database in a disposable container without network access once per ISO week. **Test restore now** and `openmapx backup verify <name> --restore-test` run the same check on demand. A live `openmapx backup restore` and a test share the restore-test lock. If a command stops unexpectedly, [check the lock holder](../docs/docs/administration/backup-and-restore.md#if-a-restore-lock-remains) before intervening. Failures raise the critical `backup-verify-failed` item with a reason. The scheduler runs one copy or restore test at a time alongside the scheduled backup.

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

Recreate existing databases with a fresh setup from the new baseline, as the
baseline changed in place. To keep copies off the host, create an age key on
another machine (`age-keygen -o openmapx-backup-key.txt`), set its public key
as a backup recipient, prepare a bucket without Object Lock with the lifecycle
rule the Backups page shows, enable `backup-target-s3`, and keep the age key
and the target's endpoint, bucket, prefix and access key together, off the
host. After a restore that stopped before its replay, run
`openmapx backup replay-erasures` before starting the API.
