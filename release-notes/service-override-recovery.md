---
impacts: [operator-action]
---

## What changes

An instance backup now includes applied service file overrides, including Traefik access rules. A fresh host restores them before starting services. Restoring data on the same host leaves its overrides in place.

## Who is affected

Operators who customize service files or protect an installation with Traefik. Pending edits, missing overrides and unexpected live proxy rules can stop an instance backup.

## Required action

Review and apply overrides, check access and verify a new [instance backup](https://docs.openmapx.org/administration/backup-and-restore/#what-gets-backed-up). Keep a [rebuilt host](https://docs.openmapx.org/administration/backup-and-restore/#rebuild-on-a-new-host) isolated until you have checked the restored rules, replaced outdated credentials and tested access.

Install beta from scratch with an empty database and new instance storage. There is no upgrade or migration path from pre-beta, including through backup and restore.
