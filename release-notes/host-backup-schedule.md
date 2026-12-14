---
impacts: [breaking, migration, operator-action]
---

## What changes

Only the host operator can set the daily backup time, turn daily backups or weekly restore tests on or off, and choose how many scheduled backups to keep locally and off-host. Admin shows the settings applied to the API. Settings updates cannot change them, and configuration imports reject them. The database constraint excludes these five keys.

## Who is affected

Instance operators, administrators and scripts that write backup settings through the Admin API.

## Required action

Install beta from scratch with an empty database and new instance storage. There is no upgrade or migration path from pre-beta, including through backup and restore.

Review the [schedule and copy limits](https://docs.openmapx.org/administration/backup-and-restore/#scheduled-backups). Set any changes in `infra/docker/.env`, run `openmapx services start api` and confirm them in **System → Backups**. Lower counts can delete older backups. The age limit applies separately. Daily backups also need a [host timer](https://docs.openmapx.org/administration/backup-and-restore/#set-up-the-host-timer).
