---
impacts: [migration, operator-action]
---

## What changes

The launcher requires a pinned release and matching service definitions. Recovery checks the update again after confirmation and repeats interrupted configuration publication and service checks. The agent repairs interrupted status writes from the latest attempt, including host recovery. Finish can close an interrupted launch or a saved render that never became current. Rollback rechecks open updates and database migrations under the lease and refuses an older PostgreSQL engine on a migrated volume. An empty or unreadable version marker blocks the volume check.

The admin API refuses pin clearing on every installation. No Activity job
is created. The database migration removes the unused pin-clear job and
audit codes from the allowed values on fresh installations.

## Who is affected

Operators installing with the launcher, recovering an interrupted update or rolling back a release.

## Required action

Run `openmapx compose release` before the first render. On an image mismatch, use the printed digest command for the first selection. On a pinned instance, retry without `--release`. Only a source checkout can clear pins or restore a locally built release. For a local backup, run `pnpm openmapx backup restore-instance <name> --local-release` from a compatible checkout. Check `openmapx update status` after an interrupted recovery. Without a pre-update backup, run `openmapx update finish`. A refused revert leaves finish available. If rollback moved the pointer and stopped, follow the service selection and lease recovery instructions in the upgrade guide before starting services. Restore a compatible backup or fix forward after a PostgreSQL major upgrade.
