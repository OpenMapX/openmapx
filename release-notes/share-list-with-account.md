---
impacts: [migration]
---

## What changes

The owner of a saved list can share it with another account on the same instance. The other account sees the current list without its notes and cannot change it, until either side ends the access. The database keeps this access in the new table `saved_list_grant`, and `share_link` accepts the mode `invite`. Both are part of the regenerated baseline migration.

## Who is affected

Nobody with a released installation: no API migration has been released yet, so the change is part of the baseline every installation starts from. Databases created from an earlier baseline cannot be migrated across a regenerated baseline.

## Required action

No action for installations. Recreate a pre-release database that was created from an earlier baseline, as for every baseline regeneration before the first release.
