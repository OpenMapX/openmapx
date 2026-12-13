---
impacts: [breaking, migration, operator-action]
---

## What changes

The host operator chooses services, downloads and updates images, and starts or stops the whole stack. Admin shows the selection, the Compose preview and host commands. Administrators can still generate configuration, apply settings, and start, stop, restart or build individual services where available.

The Admin API and SDK no longer offer service selection writes, image staging or Compose up and down. Bulk actions reject `update` and `noDeps`. Platform previews reject `reconcileServiceIds`.

## Who is affected

Host operators, administrators and clients that used these deployment controls.

## Required action

Follow [Manage services](../docs/docs/install/managing-services.md) to change the selection, pull images or update a service. Update Data Manager with the [application release](../docs/docs/install/upgrading.md).

Install beta from scratch with an empty database and new instance storage. There is no upgrade or data migration path from pre-beta, including through backup and restore.
