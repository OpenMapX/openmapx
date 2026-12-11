---
impacts: [migration]
---

## What changes

A saved label is now one per account and spelling, whatever its case: "Gym" and "gym" name the same label, and Home and Work are stored under their lower-case keys. The database enforces this with a unique index on the label's lower-case form, which replaces the previous case-sensitive constraint in the regenerated baseline migration.

## Who is affected

Nobody with a released installation: no API migration has been released yet, so the change is part of the baseline every installation starts from. Development databases created from an earlier baseline cannot be migrated across a regenerated baseline.

## Required action

No action for installations. Recreate a development database that was created from an earlier baseline, as for every baseline regeneration before the first release.
