---
impacts: [breaking, operator-action]
---

## What changes

Admin reads host status once a minute. The API reads local backups, including plaintext data, through a read-only mount and encrypts downloads and off-host copies. Data Manager needs a recent PostGIS free-space reading for Overture imports.

## Who is affected

Instance operators, administrators and clients of the Admin service logs, statistics, service checks, diagnostics and update-check endpoints.

## Required action

Set up the [watchdog timer](../docs/docs/administration/monitoring.md#set-up-the-watchdog-timer) to run `openmapx services recover-due` every minute even when automatic restarts are off. Run it after rotating backup recipients and before the next export. Status expires after three minutes.

Use `openmapx services logs <id>`, `openmapx system diagnostics --offline` and `openmapx update check` on the host. The corresponding Admin log, statistics, service check and update check endpoints are gone. Request an application diagnostics report with `{"report":true}`. The backup inventory now labels its root `host-managed`.
