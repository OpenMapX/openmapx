---
impacts: [operator-action]
---

## What changes

The host CLI asks before deleting volumes, backups, datasets, basemap copies or saved transit source metadata, and before replacing live data from a backup. Without a terminal or `--yes`, it exits with status 1 before making changes.

## Who is affected

Operators and scripts running these commands. Host timers, automatic retention, restore tests and plain `compose down` are unchanged.

## Required action

Review the targets and verify backups before adding `--yes` to unattended calls to `compose down --volumes`, `backup restore`, `backup delete`, `backup prune`, `data clean`, `data openfreemap prune` and `data source remove`. The restore option `--stop-running` only authorizes stopping services.
