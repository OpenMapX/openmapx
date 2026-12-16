---
impacts: [breaking, migration, operator-action]
---

## What changes

Only the host starts, stops, restarts and builds services and changes their settings. **System → Services** no longer offers **Apply changes**, **Start**, **Stop**, **Restart**, **Build All**, row selection with bulk actions or action presets. A service's **Configuration** tab shows each value, where it comes from, its description and the host variable that sets it, without **Save** or **Save & apply**. A value set on the host is not shown. Service credentials are still set under **Credentials**.

The Admin API has no routes for single or bulk service actions, action presets or service configuration writes. The database no longer accepts the job types `service.start`, `service.stop`, `service.core.restart` and `service.batch.run` or the audit actions `service.start`, `service.stop`, `service.restart`, `service.apply`, `service.build` and `service.config.update`. `service.restart` remains as the host watchdog's record. A service stopped on the host now raises its usual **Needs attention** item.

## Who is affected

Operators who managed containers or service settings in Admin, and anyone calling the removed Admin API routes.

## Required action

Install beta from scratch with an empty database and new instance storage. There is no upgrade or migration path from pre-beta, including through backup and restore.

Run the [host commands](https://docs.openmapx.org/install/managing-services/) from the instance directory: `openmapx services start|stop|restart <id>` and `openmapx services build <id>`. Set service options as the variables shown in Admin in `infra/docker/.env`, then run `openmapx services start <id>`. For Data Manager, follow it with `openmapx system converge`, since a start leaves a running Data Manager in place.
