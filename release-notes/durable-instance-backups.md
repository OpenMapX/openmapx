---
impacts: [breaking, migration, operator-action]
---

## What changes

Manual and scheduled backups omit generated PostGIS search and place data, embeddings, feed and release tracking, and offline package records. The nearby places setting now lives in a separate database table. Saved places, notes, extension data and the deletion journal remain recoverable in an instance backup. Automatic rollback snapshots taken before updates keep the published indexes.

## Who is affected

Operators restoring the OpenMapX database, including on the original host or with `--services postgis`. Saved and shared Overture links now need an exact ID match even when the optional search provider is disabled. A missing match returns 404 without sending the location to a geocoder.

## Required action

Keep recoverable copies of private source files. Allow time to [rebuild search and place data](https://docs.openmapx.org/administration/backup-and-restore/#rebuild-search-and-place-data) after a restore. By default, Data Manager requests Wikidata from public QLever on startup when the notable places index is missing. Check search and saved place details before reopening the service.

Install beta from scratch with an empty database and new instance storage. There is no upgrade or migration path from pre-beta, including through backup and restore.
