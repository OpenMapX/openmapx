---
impacts: [migration, operator-action]
---

## What changes

Releases are now selected by channel and default to `stable` instead of `main`. Release manifests carry required ordering fields (`sourceSequence` and `createdAt`), and the database baseline changed to add the scheduled, copy and verify backup job types.

## Who is affected

Every existing installation created before this release, especially instances tracking `main` without an explicit `OPENMAPX_RELEASE` setting. A fresh installation also defaults to `stable`, so its release check fails until a stable release is published.

## Required action

Set `OPENMAPX_RELEASE=main` explicitly on any instance that tracks development builds, or `OPENMAPX_RELEASE=preview` for named prereleases, because `stable` fails without falling back to a faster channel while no stable release is published. A fresh installation must also set `OPENMAPX_RELEASE` until a stable release exists.

Because release manifests now require ordering fields, an instance updated across this change cannot read its current configuration generation until it commits a new one. A fresh setup avoids this.

Separately, the database baseline changed to add the new backup job types.
