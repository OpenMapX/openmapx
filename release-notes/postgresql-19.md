---
impacts: [migration, operator-action]
---

## What changes

The platform database moves from PostgreSQL 18 to PostgreSQL 19, still with PostGIS 3.7. PostgreSQL 19 cannot open a database directory that PostgreSQL 18 created.

The managed Dawarich database stays on PostgreSQL 18, because Dawarich's own setup does not use PostgreSQL 19 yet.

## Who is affected

Installations with a database created by a pre-beta version. A new installation starts on PostgreSQL 19.

## Required action

Install beta from scratch with an empty database. See [Update OpenMapX](https://github.com/OpenMapX/openmapx/blob/main/docs/docs/install/upgrading.md).

If you update a pre-beta installation instead, OpenMapX keeps `postgis` on its PostgreSQL 18 image, updates everything else and reports the held service under **Needs attention**. Nothing is lost and no immediate action is needed. Do not delete the data volume to clear the notice. To move the data, follow [PostgreSQL major versions](https://github.com/OpenMapX/openmapx/blob/main/docs/docs/install/upgrading.md#postgresql-major-versions).
