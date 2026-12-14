---
impacts: [migration]
---

## What changes

Database setup records when scheduled backups can begin. A restart before the first sign-in or deletion of the oldest account can no longer make OpenMapX skip the latest missed backup. Monitoring for missed weekly restore tests uses the same setup time or the oldest available instance backup, whichever is earlier.

## Who is affected

Operators who use [scheduled backups](https://docs.openmapx.org/administration/backup-and-restore/#scheduled-backups) or weekly restore tests.

## Required action

Install beta from scratch with an empty database and new instance storage. There is no upgrade or migration path from pre-beta, including through backup and restore. Setup records the time automatically. [Configure a host timer](https://docs.openmapx.org/administration/backup-and-restore/#set-up-the-host-timer) to run daily backups.
