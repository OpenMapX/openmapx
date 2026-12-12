---
impacts: [breaking, operator-action]
---

## What changes

Bare `compose release` can only reselect the applied manifest when pins exist. After clearing, selection and startup require the manifest that was current when the pin was cleared, including after a rollback.
Host and admin renders pull missing candidate images for engine checks, preserve PostgreSQL image holds when clearing pins and recover compatible retained images after subset renders or re-enabling a database.
The agent logs each pull during these checks.
Failed recovery launches leave the update open and preserve recorded restore progress.

## Who is affected

Operators changing releases, re-enabling a database or recovering an interrupted update.

## Required action

Use `openmapx update apply` or `openmapx control rollback` to change releases.
If the check names an unreadable retained image, pull it and apply again.
If a retained cluster requires another major and no compatible image can be held, back up and migrate the cluster before enabling it.
Expiry pruning keeps the required local backup during `revert-engines` and `revert-restore`. Resume promptly while erasure journal coverage remains available.
If release update history is unreadable, repair the records and rerun local expiry pruning.
After a revert advances beyond `reverting`, continue the revert in Admin → System → Updates or run `openmapx update revert`.
