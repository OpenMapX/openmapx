---
impacts: [operator-action]
---

## What changes

TileServer GL can serve a prebuilt worldwide OpenFreeMap basemap. Data Manager automatically replaces it monthly and keeps one rollback copy.

## Who is affected

Only operators who select the local worldwide archive. Existing hosted and regional installations keep their settings.

## Required action

Before enabling `TILESERVER_BASEMAP=openfreemap`, check the size with `openmapx data openfreemap download --dry-run`, allow space for two copies and install the first archive manually. Each replacement downloads the entire archive. Set `OPENFREEMAP_REFRESH_CRON=off` to opt out or set a cron expression to change the schedule.
