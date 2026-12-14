---
impacts: [breaking, migration, operator-action]
---

## What changes

Only the host restarts services that stay unhealthy. The API no longer queues watchdog restarts. A host timer runs `openmapx services recover-due` every minute. It restarts the exact running container of a selected service after three consecutive unhealthy readings, once the container was healthy, at most three times per service per hour. It never starts a stopped container and never touches the operations agent, the API, Traefik, the Data Manager, PostGIS or Redis. It skips runs during an update, a restore or a backup, and services under a lease or depending on one. While the service stays unhealthy it keeps trying at most three times per hour, and Admin shows `service-watchdog-exhausted:<id>` while three attempts fall within the last hour.

Each attempt is recorded in the database before the restart, and nothing restarts while it cannot be recorded. Admin shows the attempts in Activity and **Needs attention**, but cannot cancel or take them over. `OPERATIONS_WATCHDOG` in `infra/docker/.env` is the only switch. Admin shows it read-only, settings updates cannot change it, and the database constraint excludes the key.

## Who is affected

Operators who rely on automatic restarts of unhealthy services, and scripts that write `operations.watchdog` through the settings API.

## Required action

Install beta from scratch with an empty database and new instance storage. There is no upgrade or migration path from pre-beta, including through backup and restore.

[Set up the watchdog timer](https://docs.openmapx.org/administration/monitoring/#set-up-the-watchdog-timer) beside the backup timer, as the deployment account from the instance directory. Without it, nothing restarts an unhealthy service. To suspend restarts, set `OPERATIONS_WATCHDOG=false` in `infra/docker/.env`.
