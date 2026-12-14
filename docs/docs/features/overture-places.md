---
title: Import Overture Places
description: Additional locally hosted places, source identity, and map publication limits.
sidebar_position: 3
---

# Import Overture Places

An instance can add a local Overture Places snapshot alongside OpenStreetMap. It can supply additional category-search results and fill gaps in place details. An Overture-only result has its own place card and GERS identifier; a matched OpenStreetMap result keeps its OSM identity.

The feature is optional and disabled by default for search and enrichment. Without it, the standard POI search can continue through OpenStreetMap and Overpass. Check each result's source credits to see what supplied it.

## Check a result

Search inside the imported region and inspect the credits. A matched result keeps its OpenStreetMap identity and uses Overture to fill gaps. Unmatched records can appear separately. Overture supplies operating status but no opening hours.

Saved places and shared links with an Overture ID need an exact match. If Overture search is disabled, a published nearby place can still supply that match. If the ID is unavailable, the place details stay unavailable. OpenMapX keeps the name and coordinates out of geocoding in this case.

## Nearby places during normal browsing

Map labels require a separate publication. OpenStreetMap supplies the base records. Optional Overture records need known open status and confidence of at least 0.5. Zoom and label collisions limit what appears. Discovery stops using a disabled publication or one whose publication or inputs are more than 90 days old. Previously downloaded tiles can remain cached for seven days.

## Releases and regional refreshes

Operators enable the data lifecycle with `OVERTURE_ENABLED=true`, prepare the chosen source region, and enable `poi-overture` and/or `knowledge-overture` under **Admin → Integrations**. The two runtime integrations are independent.

A refresh stages and checks a release before replacing the active Places snapshot. Installing a new release clears the old links. Wait for matching to finish before publishing nearby places. When you rebuild links within the same release, existing links remain available until the replacement is ready.

After restoring a rollback snapshot, check `openmapx data overture-status`. If an interrupted job still appears active, allow up to 30 minutes from its last heartbeat before choosing **Resume links**. Keep the region's OpenStreetMap PBF available. If recorded candidates or staged links are missing, Data Manager restarts extraction.

After restoring a manual or scheduled database backup, [rebuild the missing indexes](../administration/backup-and-restore.md#rebuild-search-and-place-data). Saved places survive, but Overture details may be unavailable until you publish the region again. During that time, category searches that depend on Overture alone are unavailable. Other providers can still return partial results.

The admin panel offers these operations under **Data → Overture**. **Full sync** runs the complete refresh. **Resume links** continues the installed release's durable rebuild; **Restart links from scratch** discards its resumable workspace while preserving published Places. Both show a server preview before confirmation. **Advanced recovery** exposes download, ingest and OSM extraction separately. Ingest uses the newest completed local partition for the selected region; it does not discover a newer upstream release. The worker rechecks installed Places, the region's OSM PBF and conflicting work under the shared Overture lease before execution. Follow the retained job in Activity; acceptance does not establish publication readiness.

Use [Preparing data](../install/preparing-data.md) for source preparation and the [publication reference](../developer/ambient-places-publication.md) for generation activation, status, capacity, restart, rollback, and cache behavior. Review representative local samples before publishing a larger region. Existing quality fixtures do not establish matching quality everywhere.

## Provenance, licensing, and privacy

Records retain source dataset, property, record, license, update, and release information where supplied. The UI credits sources that contributed returned records. Overture Places has multiple contributor licenses; importing a local copy does not remove their attribution obligations. Follow the recorded source terms and [Overture's attribution reference](https://docs.overturemaps.org/attribution/).

Overture search and details use local PostGIS data. Those requests do not send the user's viewport to Overture or its contributors. Other enabled geocoders, photos, knowledge providers, or external links can still contact their own sources. Check the instance's privacy information.

## Global source preparation

Planet preparation and publication require matching planet sources, substantial RAM and scratch space, bounded extraction and matching work, and completed link publication. Selecting **Planet** in the nearby-place form does not download or prepare those inputs. Follow the [global deployment runbook](../developer/ambient-places-publication.md#planet-preparation-restart-and-deployment) before attempting it. Regional source data cannot establish global coverage.
