---
impacts: [migration]
---

## What changes

Two system settings order the OSM query engines: the primary engine (`osmQuery.primaryEngine`) and the opt-in public Overpass fallback (`osmQuery.publicFallback`). The system-setting key constraint in the regenerated baseline migration accepts their keys.

## Who is affected

Nobody with a released installation: no API migration has been released yet, so the change is part of the baseline every installation starts from. Development databases created from an earlier baseline cannot be migrated across a regenerated baseline.

## Required action

No action for installations. Recreate a development database that was created from an earlier baseline, as for every baseline regeneration before the first release.
