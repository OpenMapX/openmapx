---
impacts: [breaking, security, operator-action]
---

## What changes

Downloads, CLI exports and off-host copies require age encryption. Only the operator can choose recipients, through `BACKUP_RECIPIENTS` in `infra/docker/.env`. Admin shows whether encryption is available. The platform configuration API, configuration imports and generated Admin client no longer accept `backupRecipients`.

Only complete encrypted copies count toward the off-host retention limit. Expiry still applies. Local backups stay unencrypted and can be created, checked and restored without an export key.

## Who is affected

Host operators, administrators and clients that manage platform configuration or transfer backups.

## Required action

[Set the public recipients on the host](https://docs.openmapx.org/administration/backup-and-restore/#encryption) before transferring backups. Keep private identities separate and retain any needed to read existing copies. Remove `backupRecipients` from Admin requests and configuration imports. Download clients should expect an encrypted `.omxbackup.age` file. When [rebuilding on a new host](https://docs.openmapx.org/administration/backup-and-restore/#rebuild-on-a-new-host), restrict access before starting and verify restored recipients before allowing transfers.

Install beta from scratch with an empty database and new instance storage. There is no upgrade or migration path from pre-beta, including through backup and restore.
