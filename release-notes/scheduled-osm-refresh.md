---
impacts: [operator-action]
---

## What changes

Data Manager can refresh the regional OpenStreetMap extract on a schedule. `OSM_REFRESH_CRON` turns it on. A run downloads a newer extract of `OPENMAPX_REGION`, links it to the services that use it and rebuilds an out-of-date search index for the region.

## Who is affected

Operators who want to stop downloading a new extract by hand. Without `OSM_REFRESH_CRON`, nothing is downloaded automatically.

## Required action

No action is required to keep the current behavior. To opt in, set for example `OSM_REFRESH_CRON=0 8 * * 0` in `infra/docker/.env`, then run `openmapx services start data-manager` and `openmapx system converge`. regol, geors, MOTIS streets and Overture links follow a new extract. Valhalla, OSRM, OpenTripPlanner, TileServer GL and Pelias keep their previous data until you build them on the host.
