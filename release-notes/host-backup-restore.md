---
impacts: [breaking, migration, operator-action]
---

## What changes

Only a host operator can replace live data from a backup. **System → Backups** shows the restore scope and host commands. **Test restore now** still loads the database into a disposable container.

The Admin API and SDK no longer expose the live restore operation. The audit log records completed host restores as `backup.restored`. The database migration removes the retired `backup.restore` request action.

## Who is affected

Administrators, host operators and clients that used the Admin restore endpoint.

## Required action

Replace calls to the Admin restore endpoint with the [host restore procedure](../docs/docs/administration/backup-and-restore.md#restoring). Verify the backup, review the targets and arrange downtime before restoring. Wait for any restore test to finish.

Use a fresh installation for this pre-beta change. A database with old `backup.restore` audit entries cannot apply this migration.
