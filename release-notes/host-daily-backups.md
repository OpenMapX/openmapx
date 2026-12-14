---
impacts: [breaking, operator-action]
---

## What changes

Only the host starts daily instance backups. The API no longer schedules them or takes over an interrupted run. Admin shows the schedule and the outcome of each attempt. The host can catch up while the API is stopped if PostGIS is running.

## Who is affected

Operators who rely on daily backups, including operators rebuilding an instance.

## Required action

Install beta from scratch with an empty database and new instance storage. There is no upgrade or migration path from pre-beta, including through backup and restore.

[Set up one host timer](https://docs.openmapx.org/administration/backup-and-restore/#set-up-the-host-timer) to run `openmapx backup run-due` every five minutes as the deployment account from the instance directory. The command reads the daily settings in `infra/docker/.env` each time. Check the first completed backup in **System → Backups** and test it. If an attempt fails, investigate and take a manual backup if needed.
