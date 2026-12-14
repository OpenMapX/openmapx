---
impacts: [breaking, operator-action]
---

## What changes

When the backup age limit changes, OpenMapX uses the limit recorded at the previous configuration change to preserve the earlier local expiry. Raising the host limit between pruning runs no longer extends a shorter deadline on a local backup. Each new configuration generation records the effective limit. The writer refuses to proceed if it cannot verify that record.

## Who is affected

Operators who change the backup age limit or use off-host storage.

## Required action

Install beta from scratch with an empty database and new instance storage. There is no upgrade or migration path from pre-beta, including through backup and restore.

Review [backup expiry](https://docs.openmapx.org/administration/backup-and-restore/#count-retention) before changing retention. A shorter local deadline can survive a failed configuration change. Update the bucket lifecycle separately and verify pruning before raising the age limit.
