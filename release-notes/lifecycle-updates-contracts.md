---
impacts: [migration, operator-action]
---

## What changes

Releases are now selected by channel and default to `stable` instead of `main`. Release manifests carry required ordering fields (`sourceSequence` and `createdAt`), and the database baseline changed to add the scheduled, copy and verify backup job types.

## Who is affected

Every existing installation created before this release, especially instances tracking `main` without an explicit `OPENMAPX_RELEASE` setting. Fresh installations are unaffected once a channel is selected.

## Required action

Set `OPENMAPX_RELEASE=main` explicitly on any instance that tracks development builds (or `OPENMAPX_RELEASE=preview` for named prereleases), because `stable` fails without falling back when no stable release is published. Because release manifests now require ordering fields, an instance updated across this change cannot read its previously pinned generation until it commits a new one; re-render or perform a fresh setup against the updated database baseline to avoid that gap.
