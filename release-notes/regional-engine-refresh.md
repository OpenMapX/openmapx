---
impacts: [breaking, operator-action]
---

## What changes

MOTIS prefers the regional download to older copies and checks the same staging deadline and slot limits it uses. The hosted Transitous switch covers journey planning, live transit, geocoding and rentals. Valhalla rebuilds from changed inputs at restart. Geors checks import space and can reopen a matching retained database. Tachyon checks disk space and can follow new country indexes.

## Who is affected

Operators using managed routing, transit or search services, particularly deployments with custom MOTIS resource limits or hosted Transitous queries.

## Required action

- Before starting services, replace `MOTIS_SLOT_MEMORY` and `MOTIS_SLOT_MEMORY_GB` with `SERVICE_MOTIS_OPENMAPX_MEMORY_MIB` in MiB. Replace `MOTIS_SLOT_CPU` with `SERVICE_MOTIS_OPENMAPX_CPU_LIMIT`. The defaults are 16384 MiB and four CPUs per slot. Both slots now enforce a limit of 65536 open files. Remove `MOTIS_FILE_DESCRIPTOR_LIMIT` and the warning-only `MOTIS_BUILD_TIMEOUT_HOURS`. Set `MOTIS_IMPORT_TIMEOUT_MS` for staging and `MOTIS_PROMOTE_RESTART_TIMEOUT_MS` for activation if either needs longer than one hour.
- Apply the updated configuration to Data Manager and both MOTIS services. Check the matching extract in `data/osm` before the next sync. Review `hostedRuntimeFallback` on transit-motis. Only regional-assisted deployments can use hosted queries. Timetable downloads remain a separate decision.
- Allow a maintenance window for the first Valhalla restart with linked extracts and for geors to rebuild its index. Run `openmapx check` and test a route and lookup afterwards.
- To follow newly published countries on an existing worldwide installation, run `openmapx data tachyon download planet` once after checking for local custom indexes. Install the optional daily timer from the geocoders guide if needed.
