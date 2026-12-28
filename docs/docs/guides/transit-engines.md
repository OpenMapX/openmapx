---
title: Configure public transit
description: Choose a transit provider, prepare a regional MOTIS timetable or OpenTripPlanner graph and check a real journey.
---

# Configure public transit

For a first test, choose a trip you know runs today. Check its service area, departure time and operators. A provider can find a stop without offering departures or journey planning there.

| Option                                               | Suitable for                                            | What you maintain                                                       |
| ---------------------------------------------------- | ------------------------------------------------------- | ----------------------------------------------------------------------- |
| [Transitous or a regional provider](#hosted-transit) | Testing coverage or connecting to an existing network   | Provider permissions, credentials, usage and fallback choices           |
| [MOTIS](#self-hosting-motis)                         | Local departures, journeys and managed schedule refresh | Feed scope, credentials, two service instances and replacement datasets |
| [OpenTripPlanner](#self-hosting-opentripplanner)     | Regional journey planning only                          | Local feed archives and manual graph rebuilds                           |

Use **Admin → Integrations** to configure providers and **Admin → Data → Transit** to manage local data. See the [integration directory](./integration-directory.mdx) for regional providers. Check [host capacity](../install/requirements.md) before importing schedules.

## Hosted transit

Hosted runtime requests are off by default. After approval, selecting Transitous as primary replaces local MOTIS. A local outage, empty result or coverage gap never switches a request to Transitous. Transitous can receive search text, locations, times and travel preferences, including wheelchair access, bicycle transport and transport modes. To reopen a specific connection, OpenMapX sends its legs in order with trip and stop IDs, stop coordinates and scheduled times.

For managed MOTIS, Data Manager matches the street extract named by the active slot’s `config.yml` to a recorded [extract boundary](./osm-data-queries.md#coverage-of-the-local-extract) by filename and size. This boundary can differ from the road router’s. It describes the street graph and cannot guarantee timetable coverage. A transit-only slot, an unmatched extract or a custom endpoint has no known polygon.

For a trip, every stop and each straight line between consecutive stops must fit inside the region. For stops, lines or vehicles on the map, the whole requested box must fit. Otherwise OpenMapX first tries another eligible provider in the configured order. Line patterns require a local dataset version. Even inside the extract, an empty MOTIS plan can reach another enabled planner. For example, a Germany-wide street graph with only Bavarian timetables cannot settle a journey in Berlin. A failed request also allows fallback. If only the regional provider answers outside its area, the API sets `freshness.isPartial` or, for a multi-stop plan, `partial: "area"`.

The [Transitous usage policy](https://transitous.org/api/) restricts the public API to light, open-source, non-commercial use. Coordinate with Transitous before sending automated requests, serving many users or exceeding its published planning limits. Preserve the visible link to [Transitous sources](https://transitous.org/sources/) and the underlying data credits.

Set `TRANSITOUS_CONTACT` to a monitored operator email address and apply the host configuration. Under **Data use**, approve `transitous` and enable eligible non-commercial use. Enable `hostedPrimary` only after confirming the conditions for the entire installation. The deployment contact is sent with public API requests. The shared store must be available. All consumers together are limited to 350 requests per daily budget window. This conservative limit does not replace coordination for automation or high traffic.

OpenMapX checks the health of a configured local MOTIS server. It does not poll Transitous. Check a real departure or journey to verify hosted service. Opening public transit directions can request available rental types from Transitous when it is the selected primary. OpenMapX caches those types for 15 minutes.

Other transit providers use their declared rectangles to identify relevant requests. Nearby stops and vehicles can come from several providers. After saving the configuration, approve `transitous` under **System settings → Approved source IDs**. Recheck approval when changing the contact or configuration. A saved legacy fallback is ignored.

For other coverage, enable a regional integration, configure any [required credentials and provider order](../administration/integrations-administration.md) and try the same trip. Check attribution to see who answered. Compare dates and modes before assuming a missing route means a provider failure.

To keep MOTIS queries local, turn off `hostedPrimary` in **Admin → Integrations → transit-motis**. This also covers live transit, geocoding, autocomplete and bike, car and scooter rentals. It applies even when the planner itself is disabled. Only the default `regional-assisted` profile permits hosted queries. The `regional-sovereign` and `planet` profiles block them regardless of the switch.

Without a local endpoint, the affected MOTIS features become unavailable. A failed local request or an empty result cannot trigger a Transitous query. If hosted queries unexpectedly stop, check the profile and verify the API can read the saved setting, then reload the integrations.

The switch leaves [timetable downloads](#self-hosting-motis) and other providers unchanged. Review [transit reachability](../administration/motis-operations-profiles.md#transit-reachability), other providers, mobility services and [OSM queries](./osm-data-queries.md). Enforce network restrictions independently.

## Run regional MOTIS {/* #self-hosting-motis */}

### Set the region and capacity

For a new installation using Germany, edit `infra/docker/.env`. Match the capacity settings to your available resources. For an existing live dataset, sovereign operation or experimental worldwide coverage, first read [MOTIS operations and recovery](../administration/motis-operations-profiles.md).

```dotenv
MOTIS_OPERATIONS_PROFILE=regional-assisted
TRANSITOUS_COUNTRIES=de
TRANSIT_SOURCE=build
MOTIS_REGION=europe/germany
SERVICE_MOTIS_OPENMAPX_MEMORY_MIB=16384
SERVICE_MOTIS_OPENMAPX_CPU_LIMIT=4
TRANSITOUS_SYNC_CRON=disabled
```

Check both allowed lists. Authorizing an extract during setup can still leave the country list empty. For a Germany-only installation, set `OPENMAPX_ALLOWED_REGIONS=europe/germany` and `OPENMAPX_ALLOWED_COUNTRIES=DE`. Set `OPENMAPX_REGION=europe/germany` for the shared street extract. Keep `hostedPrimary` off to serve local journeys.

`TRANSIT_SOURCE=build` downloads feeds from their origins. Omitting it in this profile selects the mirror, which requires separate approval. Review access conditions and permitted destinations first. The capacity check and street router use the extract named by `MOTIS_REGION`, falling back to `OPENMAPX_REGION`. For example, `europe/germany` selects `europe-germany.osm.pbf`. A missing file referenced by the generated configuration stops the sync before import.

MOTIS keeps two slots, so a replacement can build while the current timetable serves requests. Budget for both. Set memory and CPU once on the primary service. Compose applies them to both slots and reports those limits to Data Manager. Leave scheduled sync disabled until the first manual run succeeds.

### Prepare data and credentials

Run from the instance directory as the deployment account. Skip the download if the [matching extract](../install/preparing-data.md) already exists. MOTIS uses it for the walking or driving legs of a trip.

```bash
openmapx data download osm europe/germany
```

Wait for the download to finish. Sync uses the matching file from `infra/docker/data/osm/` directly. It pins the current file in the staging slot with a hard link where possible. If you supply an extract manually, write a new file and rename it into place between jobs. Editing a linked file in place can also change the live dataset. When there is no regional download, sync can still use a matching file in `data/gtfs/` or the live slot, in that order.

```bash
openmapx services enable motis motis-staging
openmapx services start motis motis-staging
openmapx services start api data-manager
```

Selecting `motis` also selects `motis-feed-proxy` and the private `transitous-runner`. Without countries or a feed allow-list, Data Manager skips regional sync, staleness checks and feed-proxy reloads. Both MOTIS services can wait for configuration until the first sync. Starting containers alone does not create a timetable.

If the Transitous catalog is already available, check restricted feeds before starting. Follow [Prepare transit feed credentials](../install/preparing-data.md#transit-schedule-sources) to generate and fill in the private key file on the host. Data Manager reads it at each run.

### Build the timetable

A country selection can include overlapping schedules, realtime feeds and rentals. Check which agencies the catalog removes from a national feed before disabling regional feeds. Review the licenses and endpoints for each selected source. `MOTIS_FEED_ALLOW_LIST` rejects a selection containing other schedules. It does not choose the feeds or restrict realtime and rental endpoints.

If the catalog is available, open **Data → Transit → Sources → Review transit sync**. Check country scope, missing keys and available storage, then confirm. A missing street extract can produce a warning for assisted operation and block sovereign operation. Resolve it before import.

On a new host without a cached catalog, the preview and key generator may be unavailable. Review the country selection, capacity and network access above, then start the first sync from the host. This queues a real job that prepares the catalog.

```bash
openmapx data sync --countries de
```

Follow the job in **Activity**. A sync acquires schedules, imports and tests a candidate and briefly interrupts service during promotion. The requested sources become active only after successful activation. A failed import can leave the staging container running while it waits for a retry. If the outcome is uncertain, consult [MOTIS recovery](../administration/motis-operations-profiles.md) before retrying.

Once the catalog is available, run `openmapx data source list`. If restricted feeds failed, add their keys and review a new sync in Admin. Check `openmapx services logs motis-staging --tail 100` for import errors.

Run `openmapx check` after promotion. Compare the serving slot and dataset identifier with the completed sync. A street file warning means the live file cannot be matched to the current regional download by hard link. Check the region and sync again after a replacement. A manually supplied file or a copy on another filesystem also requires manual verification.

Check the live service on the Docker host. Substitute coordinates within your extract.

```bash
curl -fsS http://127.0.0.1:8081/api/v1/health
curl -fsS 'http://127.0.0.1:8081/api/v1/map/stops?min=52.51,13.36&max=52.54,13.38'
curl -fsS 'http://127.0.0.1:8081/api/v1/plan?fromPlace=52.525,13.369&toPlace=48.140,11.558'
```

Look for stops and an itinerary with transit legs. The health endpoint can answer before queries work. Check **Data → Transit → Pipeline** for failures. Verify a departure and a trip in the app before enabling scheduled refresh. Staging uses port 8083 and does not serve the app.

### Add a feed {/* #adding-gtfs-feeds */}

Check that the compressed archive is at most 768 MiB. For a first import of a large schedule, [check capacity](../administration/motis-operations-profiles.md#check-capacity) against the publisher’s actual size.

To add a General Transit Feed Specification (GTFS) schedule, substitute its public HTTPS URL, region, attribution and actual license below. Use `--license-url` if the license has no SPDX identifier. Never embed credentials in the URL or use a private address.

```bash
openmapx data source add https://example.org/agency-gtfs.zip \
  --name "Example Transit" \
  --region de-be \
  --attribution "Example Transit" \
  --license-spdx CC-BY-4.0
```

Use `openmapx data source list` for actual IDs. Use `disable` and `enable` for reversible changes and `remove` for an operator source you no longer want. Disabling a timetable also skips realtime entries with the same catalog ID. Enabling it again respects the catalog’s own realtime exclusions. Each change queues a new sync. Check the active state before making another change.

### Schedule refresh and review catalog pins {/* #catalog-pins */}

Set `TRANSITOUS_SYNC_CRON=0 3 * * *` for daily refresh at 03:00 UTC, then run `openmapx services start data-manager` and `openmapx system converge`. Data Manager runs one data job at a time. A scheduled run that meets another job waits up to an hour for it to finish, then logs an error and leaves the work to its next date. The separate staleness check defaults to 04:00 UTC. Monitor data age even if the existing timetable keeps working.

Before using `TRANSIT_SOURCE=mirror`, confirm that your installation may fetch the prepared artifacts and use the selected feeds. Set `TRANSITOUS_MIRROR_APPROVED=true` on the host and apply the configuration. Approval of runtime requests does not authorize downloads. `build` fetches from the origins through the private runner. Both can require external data, including realtime updates. For a sovereign deployment use origin acquisition and follow the [profile requirements](../administration/motis-operations-profiles.md).

Data Manager selects the pins its release ships when the store is still empty. `openmapx transitous show` displays the current pins. `openmapx transitous bump` and the optional `TRANSITOUS_AUTO_BUMP_CRON` create proposals only. Review changes under **Data → Transit → Catalog**, validate the inactive slot and approve the exact pair before activating it.

## Run OpenTripPlanner {/* #self-hosting-opentripplanner */}

Place compatible, permitted GTFS archives in `infra/docker/data/gtfs/`. OpenTripPlanner (OTP) includes **every top-level `.zip`** there, regardless of region. Check the schedules before building. The build rejects planet inputs and extracts over 50 billion bytes. Its default Java heap is `-Xmx24g`, separate from the runtime's 16 GiB container limit. Use `OTP_BUILD_JAVA_TOOL_OPTIONS` to adjust the build heap.

Stop `otp` before rebuilding. Run the following on the Docker host.

```bash
openmapx data download osm europe/germany
openmapx services enable otp
openmapx services build otp --region europe/germany
openmapx services start otp
openmapx services start api
curl -fsS http://127.0.0.1:8090/otp/gtfs/v1 \
  -H 'Content-Type: application/json' \
  -d '{"query":"query OtpReadiness { __typename }"}'
```

A `data.__typename` response means GraphQL is reachable. Enable `transit-otp`, plan a journey in the app and check its attribution and transit legs. Each ride also lists its stops, with live times if your router configuration has real-time updaters. The adapter does not provide departure boards or stop search. For a [separately hosted OTP](../install/configuration.md#backend-endpoint-overrides), deselect the local service and apply the API configuration. Enter the same base URL, including any path, in **OpenTripPlanner endpoint URL** and **Operator-controlled endpoint**. The planner stays unconfigured if these differ. Check the server details on `/privacy` before accepting queries.

Rebuild after replacing schedules, street data or `otp/config/build-config.json`. Apply [router configuration changes](../install/managing-services.md#service-file-overrides) with `openmapx services start otp`. A MOTIS sync does not rebuild OTP.
