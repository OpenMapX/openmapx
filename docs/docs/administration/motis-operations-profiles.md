---
title: Maintain a MOTIS timetable
description: Choose a transit profile, check capacity, recover a failed import and configure optional travel-time calculations.
---

# Maintain a MOTIS timetable

For a new server, follow [Set up regional MOTIS](../guides/transit-engines.md#self-hosting-motis). For an existing server, check **Admin → Data → Transit** before changing the region, catalog or runtime. A request to change feeds can succeed while the active timetable still serves the previous set.

## Profiles

| `MOTIS_OPERATIONS_PROFILE`    | Acquisition and runtime                                                                                                                                                                                                                                           |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `regional-assisted` (default) | Select countries or feeds. Use origin downloads or approve the mirror separately. [Hosted Transitous](../guides/transit-engines.md#hosted-transit) replaces local MOTIS only when selected as primary and approved. A local failure never switches to Transitous. |
| `regional-sovereign`          | Use a pinned catalog, origin downloads and local OpenStreetMap data. Requires independent network isolation.                                                                                                                                                      |
| `planet` (experimental)       | Requires explicit `MOTIS_PLANET_CONFIRM=true` and measured capacity. An empty country list never selects the world.                                                                                                                                               |

For a sovereign installation set `TRANSIT_SOURCE=build` and disable `hostedPrimary` in `transit-motis`. Remove Transitous artifact URLs, route downloads through the local feed proxy and enforce an outbound allow-list at the network boundary. Check the source manifest for the origin, license, checksums and transformations. Review [other integrations and fallbacks](../guides/transit-engines.md) separately.

## Check capacity

Review the sync preview in **Admin → Data → Transit**. The disk estimate is the free space needed for the next build. The current timetable and any rollback copies already occupy space on the volume. Keep both slots intact.

OpenMapX uses the selected archives in the feed directory and the active slot. It allows 25 MiB for each feed with no size history, estimates space for downloads, temporary files, timetable and street indexes, a possible copy of the street extract and the proxy cache, then adds 20% headroom. After download it checks the actual input sizes before reusing the inactive slot, then checks remaining space again before import. A first download or a growing feed can still exceed the estimate. If the check fails, free space or select fewer sources and repeat the preview. If a volume quota is lower than the free space the filesystem reports, set `MOTIS_FREE_DISK_BYTES` to cap the estimate of available space.

Before a refresh can rewrite inputs shared with a running timetable, Data Manager copies the shared files. A catalog validation can also copy the previous healthy slot for rollback. Each copy has a separate check for the larger of the copy size and the profile minimum (40 GiB for regional operation), plus 64 MiB. Check the peak disk and memory use during a second sync while the first timetable serves journeys.

Set `SERVICE_MOTIS_OPENMAPX_MEMORY_MIB` and `SERVICE_MOTIS_OPENMAPX_CPU_LIMIT` on the primary service. Both slots receive the same limits, by default 16 GiB, four CPUs and 65,536 open files each. These are ceilings. Allow for both services running together and leave resources for other processes.

The preflight reports the staging readiness deadline set by `MOTIS_IMPORT_TIMEOUT_MS` in hours. Activation has its own wait, `MOTIS_PROMOTE_RESTART_TIMEOUT_MS`. Each defaults to 3,600,000 milliseconds (one hour). Both waits count towards the overall 24-hour transit sync budget. If you enable `MOTIS_ROUTE_SHAPES=missing` for feeds lacking geometry, measure its extra memory, disk and import time on staging first.

### Planet acceptance gate

The experimental minimums of 64 GB RAM, 8 CPUs and 500 GB free disk only allow the attempt. For a capacity review, run `pnpm -C services/data-manager qualify:planet /absolute/path/report.json` from a checkout. Use the [report schema](https://github.com/OpenMapX/openmapx/blob/main/services/data-manager/src/jobs/transitous/planet-acceptance.ts) and record failures, dataset age, resource use, latency and rollback results as well as successful builds. A passing report only evaluates the supplied measurements.

## Two-slot activation and recovery

The staging container can be healthy while waiting for work. Promotion separately requires a serving candidate and a successful query. Preflight includes the space needed to isolate shared timetable files before writing. `MOTIS_FREE_DISK_BYTES` can lower the usable space estimate, never raise it above filesystem availability.

MOTIS keeps two dataset slots under `infra/docker/data/motis/slots/`. The `live` alias names the slot the `motis` service serves. While a candidate is tested, the `staging` alias names the other slot for `motis-staging`. The first sync creates the layout. Data Manager switches slots itself; neither MOTIS container is recreated.

1. Sync replaces the contents of the inactive slot. Once that starts, only the live timetable and any separately retained catalog copy are available for recovery. `motis-staging` imports it, and Data Manager tests it. Keep both services running. A build can take considerable time.
2. Promotion stops `motis-staging`, then points `live` at the candidate. `motis` stops its old server before it imports and serves the new slot, so the primary serves one timetable at a time. Data Manager waits until `motis` reports the new slot, then tests the normal query URL before recording the new active slot.
3. Check **Activity** and compare requested and active sources with `openmapx data source list`. Look up a known stop and departure for its local service day and plan a journey. Reopen route details after promotion because pattern identifiers depend on the dataset.

If a candidate fails validation, the previous timetable stays active. A candidate that does not serve or fails its tests is rolled back: `live` names the previous slot again. If Data Manager stops during a switch, it points `live` back at the recorded slot and stops staging when it starts again. Each MOTIS container records the slot it serves in `infra/docker/data/motis/serving-live.json` or `serving-staging.json`; `openmapx services logs motis` shows its restarts. If an outcome is unknown, inspect the original job and [check host operations](../install/upgrading.md#operations-whose-outcome-is-unknown). Avoid manually moving directories or aliases or repeating the request. Confirm slot identity, feed proxy and query results before retrying.

[Ordinary backups](./backup-and-restore.md) exclude the compiled timetable. If you need a separate recovery copy, preserve slot state, manifests, capability results, configuration, attribution, licenses, lockfiles and any associated databases. Rehearse activation and rollback on a separate host.

## Pin upgrades

`openmapx transitous bump` proposes an immutable Transitous/Atlas and GBFS catalog pair. It leaves the active pair unchanged.

1. Enable and apply `MOTIS_GBFS_CATALOG_ENABLED=true`. Initialize the slot layout with a successful sync.
2. Review sources, countries, URLs, attribution and licenses under **Data → Transit → Catalog**. Resolve unknown rights. [Configure required keys](../install/preparing-data.md#transit-schedule-sources) for the proposed pair.
3. Choose **Validate inactive slot**. Allow storage for the archived inactive generation. The check runs functional queries against the candidate, then restores the current proxy and stops staging.
4. Review the exact changes and choose **Activate validated pair** within 24 hours. Data Manager selects the pair only after the candidate serves. Changes to credentials, countries, policy, overlay or dataset can require a new validation. Follow the same job after a disconnect.

## Transit reachability

The travel-time map estimates walking distance in a straight line from reachable stops. It can cross barriers. With limited WebGL support, users may see stop dots. The estimated calculation can send the origin to Transitous. Check [provider restrictions](../guides/transit-engines.md) before enabling public use.

### Exact filtering

Exact checks filter up to 200 individual Explore destinations on **local MOTIS only**. They require a healthy promoted instance with street routing, a successful one-to-many test and limits supporting 90 minutes and 900-second walk segments. The assumed speed is 1.2 metres per second. A failed check leaves all results visible. Destination coordinates for this check never go to hosted fallbacks.

Before enabling `exactReachabilityEnabled` in `transit-motis`, benchmark the experimental endpoint on a local test deployment. From a source checkout, replace the coordinates and port with values inside your prepared coverage.

```bash
node scripts/benchmark-motis-reachability.ts \
  --base-url http://127.0.0.1:8081 --lat 52.525 --lng 13.369
```

Require zero measured failures and a 200-destination 95th percentile at or below 30 seconds. Verify cancellation and rate limits after enabling. Disable the option if ordinary journey planning suffers.

### Exportable polygons

`exportableIsochronesEnabled` is also off by default and requires exact filtering. The GeoJSON contains the origin, time, source, attribution and sampling details. Check clipping and reported ground resolution. Up to 2,048 routed samples cover at most 900 km². Interpolated boundaries can miss reachable areas. A box spanning the antimeridian is invalid.

Test against the OpenMapX API on a development instance, using its actual port.

```bash
node scripts/benchmark-transit-isochrone-accuracy.ts \
  --base-url http://127.0.0.1:3001 --lat 52.525 --lng 13.369 --minutes 30
```

Inspect differences more than two cells from the boundary. Only one calculation runs at a time. Respect `Retry-After` on HTTP 429. If sampling exceeds 60 seconds, keep exports disabled while investigating capacity.
