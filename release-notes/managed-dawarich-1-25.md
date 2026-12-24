---
impacts: [migration, security, operator-action]
---

## What changes

The managed Dawarich bundle moves from Dawarich 1.19.0 to 1.25.0, its database from PostGIS 3.6 to 3.7 and its dedicated Redis from 8.10 to 8.12. The Dawarich releases update Rails, Rack, OAuth and other libraries with published security advisories and fix findings of a security audit. Integration API keys are no longer returned by Dawarich's settings API.

On first start, Dawarich migrates its database. Background jobs then permanently delete points saved without a location, check imports without speed data and link points to their country. Distances of a day can change slightly because time spent in one place no longer counts.

PostGIS 3.7 no longer includes the TIGER geocoder that the PostGIS 3.6 image installed. OpenMapX removes it from the Dawarich database at the app's next start and updates PostGIS there. Redis 8.12 saves its data in a format Redis 8.10 cannot read.

OpenMapX no longer compares the Dawarich version in the registered sign-in client, so existing clients keep working without a change.

## Who is affected

Installations that run the managed Dawarich bundle. External Dawarich instances connected by URL and API key are unaffected.

## Required action

Create a backup that includes `dawarich-app` and `dawarich-postgis` before updating, and let running imports finish. The migrations cannot be rolled back. An update that fails and returns to the previous images leaves the Dawarich database migrated, so restore that backup before using the old version again, and delete the `openmapx-dawarich-redis-data` volume.

On a small server with a long history, set `SERVICE_DAWARICH_APP_SKIP_POINT_DIMENSION_BACKFILL=1` in `infra/docker/.env` first to defer the jobs that read all points.

Create a new backup once Dawarich runs. A Dawarich database backup taken before the update cannot be restored into the new database image without extra steps. See [Restore a database backup from PostGIS 3.6](https://github.com/OpenMapX/openmapx/blob/main/docs/self-hosting/dawarich.md#restore-a-database-backup-from-postgis-36).
