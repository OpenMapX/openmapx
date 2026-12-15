---
impacts: [breaking, operator-action]
---

## What changes

`openmapx ext update` creates the backup before an extension update on the host and only then queues the update. The backup is named `pre-extension-update-<id>-<time>` and holds the OpenMapX database and the backup-enabled volumes of the extension's enabled services. If the backup fails, nothing is queued. The update job and the operations agent no longer create backups.

The API no longer disables an extension this OpenMapX version cannot run. It leaves the extension's integrations unloaded and raises a critical item under **Needs attention** that names `openmapx ext disable <id>`. The extension's services keep running until the host operator acts. An API process started with `OPENMAPX_API_SERVE_ONLY=1` also leaves that code out of itself; only the process that runs the background work raises the items. When a disabled extension's services are still selected or running, a critical item names the same command, which now also accepts an extension that is already disabled and finishes its teardown.

## Who is affected

Operators who update community extensions or run a release that cannot run an installed extension.

## Required action

Install beta from scratch with an empty database and new instance storage. There is no upgrade or migration path from pre-beta, including through backup and restore.

Run `openmapx ext update` from the instance directory on the host, as before. After an OpenMapX update, check **Needs attention** and run `openmapx ext disable <id>` for each extension it names, then update or uninstall the extension.
