---
impacts: [breaking]
---

## What changes

Catalogue entries use the same protocol requirements as extension manifests. Inline extensions retain both requirements during installation.

## Who is affected

Authors of custom catalogues that declare minimum protocol versions on entries.

## Required action

Rename `minPlatform` to `platform` and `minWebPlatform` to `webPlatform` before updating. Entries that only link to a manifest need no change.
