---
impacts: [breaking, operator-action]
---

## What changes

Only the host operator can set the maximum backup age. **System → Backups** shows the applied limit or **Unavailable**. Platform configuration and configuration transfers no longer include `backupRetentionDays`. Previews reject the field even when its source is `host`. Backup pruning reports `host` as its policy source.

## Who is affected

Instance operators, administrators and clients that read or submit platform configuration.

## Required action

Install beta from scratch with an empty database and new instance storage. There is no upgrade or migration path from pre-beta, including through backup and restore.

Remove `backupRetentionDays` from platform requests. Read `retentionDays` from `GET /api/admin/services/backups` for the applied limit. Review [backup expiry and off-host pruning](https://docs.openmapx.org/administration/backup-and-restore/#count-retention) before changing `RETENTION_BACKUP_DAYS` in `infra/docker/.env`. Apply the change with `openmapx compose up` after reviewing the selected services. Earlier deadlines still apply.
