---
impacts: [operator-action]
---

## What changes

The launcher requires a pinned release and matching service definitions. Recovery checks the update again after confirmation and repeats interrupted configuration publication and service checks. Rollback refuses an older PostgreSQL engine on a migrated volume. An empty or unreadable version marker blocks the volume check.

## Who is affected

Operators installing with the launcher, recovering an interrupted update or rolling back a release.

## Required action

Run `openmapx compose release` before the first render. If the image differs, use the printed command with the selected release digest. Clear pins only from a source checkout. Check `openmapx update status` after an interrupted recovery. If rollback moved the pointer and stopped, follow the service selection and lease recovery instructions in the upgrade guide before starting services. Restore a compatible backup or fix forward after a PostgreSQL major upgrade.
