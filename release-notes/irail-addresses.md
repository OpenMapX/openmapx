---
impacts: [operator-action]
---

## What changes

iRail moved its API to new addresses. OpenMapX now uses them, so Belgian stations, boards, trains and connections load again.

## Who is affected

Installations that have approved the source `irail`.

## Required action

After the update, approve `irail` again under **Admin → Settings → Data use → Approved source IDs**. An approval covers the exact addresses, so the earlier one no longer works. If `DATA_USE_APPROVED_SOURCES` is set, replace the old `irail` code with the one shown under **Review codes for environment overrides**. Until then, Belgian trains come from the other timetables only.
