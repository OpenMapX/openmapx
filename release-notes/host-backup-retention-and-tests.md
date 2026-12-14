---
impacts: [breaking, operator-action]
---

## What changes

The host timer that takes the daily backup also deletes local backups beyond the count to keep and runs the weekly restore test. The API no longer queues either. Admin still shows the test results and raises an alert for a failed or overdue test. A weekly test that stops before it records a result is recorded as failed and tried once more that week.

## Who is affected

Operators who rely on the local backup count or the weekly restore test.

## Required action

Install beta from scratch with an empty database and new instance storage. There is no upgrade or migration path from pre-beta, including through backup and restore.

[Set up one host timer](https://docs.openmapx.org/administration/backup-and-restore/#set-up-the-host-timer) to run `openmapx backup run-due` every five minutes. Without it, only the age limit removes local backups and no weekly test runs. The command reads `BACKUPS_KEEP_LOCAL` and `BACKUPS_VERIFY_WEEKLY` from `infra/docker/.env` on each check and refuses an invalid value. With systemd, a daily backup that comes due during a restore test starts after the test ends.
