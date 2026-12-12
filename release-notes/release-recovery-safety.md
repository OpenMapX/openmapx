---
impacts: [breaking, operator-action]
---

## What changes

Bare `compose release` can only reselect the applied manifest when pins exist.
Host and admin renders preserve PostgreSQL image holds when clearing pins and recover compatible retained images after subset renders or re-enabling a database.
Failed recovery launches leave the update open and preserve recorded restore progress.

## Who is affected

Operators changing releases, re-enabling a database or recovering an interrupted update.

## Required action

Use `openmapx update apply` or `openmapx control rollback` to change releases.
If a retained cluster requires another major and no compatible image can be held, back up and migrate the cluster before enabling it.
After a revert advances beyond `reverting`, continue with `openmapx update revert`.
