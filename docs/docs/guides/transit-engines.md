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

Use **Admin → Integrations** to configure providers and **Admin → Data → Transit** to manage local data. Check [host capacity](../install/requirements.md) before importing schedules.

## Hosted transit

For a regional network, filter the [integration directory](./integration-directory.mdx) by **Transit**. For example, [iRail](./integration-directory.mdx#transit-irail) lists the station, time and other details sent for Belgian rail connections. Check the operator’s license before enabling a service. Entur covers Norway without an account. Transport for London needs a free key from its [API portal](https://api-portal.tfl.gov.uk/).

[Configure the provider](../administration/integrations-administration.md#configuring-an-integration) and [review its source](../administration/integrations-administration.md#data-use-policy) in **Admin → Settings → Data use → Approved source IDs**. If you see **Operation unavailable for this integration**, choose another provider. Try a trip and check the date, modes and credits to see who answered.

### Use Transitous instead of local MOTIS

Transitous is off by default. It **replaces local MOTIS** for journeys, live transit, geocoding, autocomplete and shared rentals. A local outage, an empty result or a gap in coverage never switches a query to Transitous.

[Public API use](https://transitous.org/api/) is limited to light, open-source, non-commercial use. Coordinate with Transitous before automating queries, serving many users or exceeding its published planning limits. Keep the link to [Transitous sources](https://transitous.org/sources/) and the underlying credits visible.

Transitous receives your operator contact and application version. Requests can include search text, locations, times and preferences such as wheelchair access, bicycle transport and modes. Reopening a connection sends the legs in order, including trip and stop IDs, stop coordinates and scheduled times.

1. In `infra/docker/.env` set `TRANSITOUS_CONTACT` to a monitored email address. Only `MOTIS_OPERATIONS_PROFILE=regional-assisted` (the default) permits hosted queries. [Apply the host settings](../install/configuration.md#deployment-settings).
2. In **Admin → Integrations → MOTIS/Transitous Transit**, enable `hostedPrimary` and save. This choice applies even if the planner itself is disabled.
3. Allow **Non-commercial sources** only if eligible. [Review the saved configuration](../administration/integrations-administration.md#data-use-policy) and select `transitous` under **Admin → Settings → Data use → Approved source IDs**.
4. Check a departure and a real journey. OpenMapX probes local MOTIS for health, never Transitous. Check the profile, contact and approval after configuration changes. **Local queries only** blocks hosted requests.

The shared store must be available. All consumers together have a budget of 350 requests per 24-hour window. Opening directions can request rental types, cached for 15 minutes.

Turn off `hostedPrimary` to use local MOTIS again. Without a local endpoint those features become unavailable. Review [timetable downloads](#self-hosting-motis), [reachability](../administration/motis-operations-profiles.md#transit-reachability), other providers, mobility services and [OSM queries](./osm-data-queries.md) separately. Enforce network restrictions independently.

### Which provider answers?

An empty or failed MOTIS journey can reach another enabled planner. A German street graph with only Bavarian timetables cannot settle a journey in Berlin. Nearby stops and vehicles can come from several providers.

<details>
<summary>How boundaries affect provider order</summary>

Managed MOTIS uses the [boundary](./osm-data-queries.md#coverage-of-the-local-extract) of the street extract named by the active slot's `config.yml`, matched by filename and size. It can differ from the road router's boundary. A transit-only slot, unmatched extract or custom endpoint has no known polygon. Other providers can declare rectangles.

Every stop and straight line between stops must fit inside the region. For map requests, the entire box must fit. Otherwise OpenMapX tries other eligible providers first. Line patterns need a local dataset version. A regional answer outside its area carries `freshness.isPartial` or, for a multi-stop plan, `partial: "area"`.

</details>

## Run regional MOTIS {/* #self-hosting-motis */}

### Set the region and capacity

For a new installation, edit `infra/docker/.env`. This example uses Germany. Keep `hostedPrimary` off to serve local journeys. For existing data, sovereign operation or experimental worldwide coverage, first read [MOTIS operations and recovery](../administration/motis-operations-profiles.md).

```dotenv
MOTIS_OPERATIONS_PROFILE=regional-assisted
TRANSITOUS_COUNTRIES=de
TRANSIT_SOURCE=build
OPENMAPX_REGION=europe/germany
OPENMAPX_ALLOWED_REGIONS=europe/germany
OPENMAPX_ALLOWED_COUNTRIES=DE
TRANSITOUS_SYNC_CRON=disabled
```

- **Downloads.** `build` fetches feeds from their origins. Omitting it in this profile selects the mirror, which requires [separate approval](#catalog-pins). Check network access and terms first.
- **Region.** `MOTIS_REGION` overrides `OPENMAPX_REGION` for street routing and capacity checks. Match the extract to your timetable. [Admin permissions](../install/configuration.md#regional-defaults) for regions and countries are separate. Preserve other required entries when editing the lists.
- **Capacity.** [Budget for two slots](../administration/motis-operations-profiles.md#check-capacity) so the live timetable can serve requests while its replacement builds. Leave scheduled sync disabled until a manual run succeeds.

### Prepare data and credentials

Run from the instance directory as the deployment account. Skip the download if the [matching extract](../install/preparing-data.md) already exists. MOTIS uses it for the walking or driving legs of a trip.

```bash
openmapx data download osm europe/germany
```

Wait for the download to finish. Sync uses the matching file from `infra/docker/data/osm/`, then checks `data/gtfs/` and the live slot if that file is missing.

Sync pins the file in the staging slot with a hard link where possible. If you supply an extract manually, write a new file and rename it into place between jobs. Editing a linked file in place can change the live dataset.

```bash
openmapx services enable motis motis-staging
openmapx services start motis motis-staging
openmapx services start api
openmapx services start data-manager
openmapx system converge
```

`motis` also selects `motis-feed-proxy` and the private `transitous-runner`. Both MOTIS services can wait for configuration until the first sync.

`system converge` applies pending changes to running services. [Verify Data Manager picked up the changes](../install/configuration.md#deployment-settings). Without countries or a feed allow-list it skips regional sync, staleness checks and feed-proxy reloads.

### Build the timetable

A country can include overlapping schedules, realtime feeds and rentals. Check which agencies the catalog removes from a national feed before disabling regional feeds. Review licenses and endpoints. `MOTIS_FEED_ALLOW_LIST` rejects schedules outside the list. It neither selects feeds nor restricts realtime or rental endpoints.

**With a cached catalog**, [configure feed credentials](../install/preparing-data.md#transit-schedule-sources) on the host. Data Manager reads the key file at each run. Open **Data → Transit → Sources → Review transit sync**. Check countries, missing keys and storage. Resolve street extract warnings before confirming. A missing file named by the generated configuration stops import.

**Without a catalog**, the preview and key generator may be unavailable. Review country scope, capacity and network access above. Start the first sync from the host to prepare the catalog. This queues a real import.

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

Set `TRANSITOUS_SYNC_CRON="0 3 * * *"` for daily refresh at 03:00 in the Data Manager time zone, then run `openmapx services start data-manager` and `openmapx system converge`.

Data Manager runs one data job at a time. A scheduled run that meets another job waits up to an hour for it to finish, then logs an error and leaves the work to its next date. The separate staleness check defaults to 04:00. Monitor data age even if the existing timetable keeps working.

Before using `TRANSIT_SOURCE=mirror`, confirm that your installation may fetch the prepared artifacts and use the selected feeds. Set `TRANSITOUS_MIRROR_APPROVED=true` on the host and apply the configuration. Approval of runtime requests does not authorize downloads. `build` fetches from the origins through the private runner. Both can require external data, including realtime updates. For a sovereign deployment use origin acquisition and follow the [profile requirements](../administration/motis-operations-profiles.md).

Data Manager uses release pins for an empty store. Inspect them with `openmapx transitous show`. `openmapx transitous bump` and `TRANSITOUS_AUTO_BUMP_CRON` only propose updates. [Review, validate and approve each pair](../administration/motis-operations-profiles.md#pin-upgrades) before activation.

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

A `data.__typename` response means GraphQL is reachable. Enable `transit-otp`, plan a journey in the app and check its attribution and transit legs. Each ride also lists its stops, with live times if your router configuration has real-time updaters. The adapter does not provide departure boards or stop search.

For a [separately hosted OTP](../install/configuration.md#backend-endpoint-overrides), deselect the local service and apply the API configuration. Enter the same base URL, including any path, in **OpenTripPlanner endpoint URL** and **Operator-controlled endpoint**. The planner stays unconfigured if these differ. Check the server details on `/privacy` before accepting queries.

Rebuild after replacing schedules, street data or `otp/config/build-config.json`. Apply [router configuration changes](../install/managing-services.md#service-file-overrides) with `openmapx services start otp`. A MOTIS sync does not rebuild OTP.
