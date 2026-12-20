---
impacts: [breaking, migration, operator-action]
---

## What changes

Only the host creates, verifies, test-restores, deletes and prunes local backups. **System → Backups** no longer offers **Create backup**, **Test restore now**, **Delete backup** or **Preview expired backups**, and the Admin API has no routes for them. Admin still shows the backup status, the list and what needs attention, copies a backup off-host, deletes a copy on the off-host target and downloads a backup.

Deleting a copy on the target now happens at once instead of as a job in **Activity**. Its route is `DELETE /api/admin/services/backups/{name}/copy`.

The database no longer accepts the job types `backup.operation.run`, `backup.verify.run` and `backup.prune` or the audit actions `backup.create`, `backup.verify` and `backup.prune`.

## Who is affected

Operators who took, tested, deleted or pruned backups in Admin, and anyone calling the removed Admin API routes.

## Required action

Install beta from scratch with an empty database and new instance storage. There is no upgrade or migration path from pre-beta, including through backup and restore.

Run the [host commands](https://docs.openmapx.org/administration/backup-and-restore/#creating-a-backup) from the instance directory as its owner: `openmapx backup create`, `openmapx backup verify <name>`, `openmapx backup verify <name> --restore-test`, `openmapx backup delete <name> --yes` and `openmapx backup prune --yes`. The [host timer](https://docs.openmapx.org/administration/backup-and-restore/#set-up-the-host-timer) keeps taking the daily backup, deleting local backups beyond the count and running the weekly restore test.
