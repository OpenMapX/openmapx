---
title: Configure OpenStreetMap queries
description: Choose regol or Overpass, configure hosted place searches, refresh an extract and verify which engine answers.
---

# Configure OpenStreetMap queries

OpenMapX uses OpenStreetMap (OSM) queries for nearby places, transit stops, landmarks along a route, hiking trails and other map features. These requests are separate from [address search](./geocoders.md) and [base map tiles](./map-tiles.md).

## Engine order and public requests

**Primary OSM query engine** (`OSM_QUERY_PRIMARY_ENGINE`) defaults to `auto`. Choose a service and run the commands below from the instance directory as its owner. Keep OpenStreetMap credits visible.

1. [regol-server](#enabling-regol-server) serves regional snapshots and supports the subset of Overpass QL used by OpenMapX.
2. [Overpass](#enabling-overpass) supports general queries and regular replication.
3. Eligible community engines follow in service ID order.

Selecting a built-in engine moves it first while enabled. A temporary outage can send a query to another local engine. A query unsupported by regol can go to local Overpass. An empty answer, rate limit or redirect stops the query. Review [OpenConditions](#openconditions) separately.

Without a local engine, you can use your own Overpass-compatible server. Set `OVERPASS_URL` and `OVERPASS_CONTROLLED_ENDPOINT` to the same base URL without credentials and [apply the API environment](../install/configuration.md#settings-and-their-variables). This server can receive map bounds, coordinates along a route and search terms. It cannot back up a local engine. Harbour queries require a local engine.

Public Overpass servers, including overpass-api.de and the Kumi and Private.coffee mirrors, are unavailable. `OSM_QUERY_ALLOW_PUBLIC_OVERPASS` cannot enable them.

### Optional hosted place searches

The paid overpass.ch service can receive map bounds, search text and filters. It can log metadata including query hashes. This approval covers only place searches. Address searches, landmarks, worker imports and other OSM features remain separate.

1. Check that the [paid Overpass plan](https://overpass.ch/docs) covers your deployment, API clients and personal data processing.
2. In **Admin → Integrations → Overpass POI Search**, set **overpass.ch service agreement** to `paid-approved`. Save a dedicated **overpass.ch server key** under **Credentials**. Choose **Hosted point of interest searches** and save.
3. [Approve](../administration/integrations-administration.md#data-use-policy) `overpass-ch-poi` under **Admin → Settings → Data use → Approved source IDs**. Check the provider dashboard after a test search.

The default is `off`. Use `primary` for direct requests or `outage` for temporary failures of applied services. **Local queries only** suspends both. Disable outage backup before maintenance to keep queries local.

The current engines cannot confirm loaded boundaries. Consequently `coverage` always stays local and `coverage-and-outage` permits only outage backup. The deployment needs shared storage and allows one request at a time, at least two seconds apart, up to 5,000 attempts per 31 days. Monitor other clients on the account separately.

### Coverage of the local extract

Data Manager records the checksum of each downloaded extract and, where available, the region's Geofabrik `.poly` boundary. The download identifies an input. An index, graph or archive can still serve the previous region. OpenMapX asks the selected local OSM query engines regardless of the downloaded boundary. An empty answer can mean the region is absent from the index. It does not trigger a hosted search.

[Valhalla](./routing-engines.md#valhalla) and [regional maps](./map-tiles.md#show-a-map-beyond-your-local-extract) can match their loaded data to boundaries recorded for the build. If the download lacks a boundary, run `openmapx data download osm <region>` again for a Geofabrik region and verify the download before rebuilding. An unchanged extract need not be downloaded again. Planet files and sources without a supported polygon have unknown geographic coverage.

## Run regol-server {/* #enabling-regol-server */}

[regol-server](https://github.com/OpenMapX/regol-server) runs on Linux amd64. Keep it on trusted networks. **It has no authentication.** The default host port is loopback `127.0.0.1:8084`. Never expose it through a public proxy.

[Check disk and memory](#sizing-and-troubleshooting) before downloading. Use one regular file in `infra/docker/data/osm/`, readable by the deployment user. Skip the download if the correct extract exists.

Reserve `infra/docker/data/regol-server` for one server on a local filesystem supporting locks, hard links and durable rename. The deployment user must own the directory and have write access. For a [migration](#moving-from-overpass), keep Overpass first until testing is complete.

```bash
openmapx data download osm europe/germany
openmapx services enable regol-server
openmapx services start regol-server
curl -sS http://127.0.0.1:8084/api/status
```

### Readiness and refresh

While building the first index, status, health and query requests return HTTP 503. Check `regol: data` for the source timestamp, `regol: gol` for the active index and `regol: build` for progress or failure. Once ready, query an area in your extract. This example looks for cafés in Berlin.

```bash
curl -fsS http://127.0.0.1:8084/healthz
curl -fsS --get \
  --data-urlencode 'data=[out:json];node[amenity=cafe](52.5,13.3,52.6,13.5);out 5;' \
  http://127.0.0.1:8084/api/interpreter
```

Expect matching nodes in `elements`. Run `openmapx services start api` to apply the [selection](../install/managing-services.md#service-selection). This can briefly interrupt the API. Verify **Admin → System → Deployment**.

To refresh, download a replacement for the same region and run `openmapx data link`. Never overwrite the linked file in place or modify a mapped index. To automate this, [set a schedule](../install/preparing-data.md#refresh-the-extract-on-a-schedule). regol has no replication.

The server checks every 300 seconds by default. After two stable observations, it builds the replacement while the active index serves requests. Run `openmapx check` to verify the active index, source timestamp and build state. A failed rebuild produces a warning while the previous index still answers queries.

### Sizing and troubleshooting

Allow at least 2.5 times the extract size **free** before a build, in addition to the current and previous indexes. Reserve more space for temporary spill files. For example, a 4.9 GB Germany extract with two 8.2 GB indexes needs about 35 GB in total, plus spill space.

The builder starts spilling to disk at 25% of the container memory limit by default (2048 MiB in an 8 GiB container). Peak memory can be several times the threshold. Leave room for queries. If you raised `SERVICE_REGOL_SERVER_REGOL_BUILD_MEMORY_MIB` in `infra/docker/.env`, review it before upgrading. Remove the override to use the automatic threshold. The server rebuilds after a version change and continues serving the old index during the build.

Check `openmapx services logs regol-server`, disk space, directory ownership and the six-hour build timeout if progress stops. Failed refreshes keep the serving index and retry with increasing delays.

At startup the server tries `state.previous.json` if the current index or `state.json` is unreadable. If both fail, stop the service and recover a matching manifest and index together. Indexes are derived data excluded from volume backups. Inspect leftover files offline before removing anything.

## Run Overpass {/* #enabling-overpass */}

Configure replication in `infra/docker/.env` before starting. The default feed covers the planet. Applying it to a regional import can bring in changes from outside the extract. For the Germany example, use the matching feed.

```dotenv
OVERPASS_DIFF_URL=https://download.geofabrik.de/europe/germany-updates/
```

Check `OVERPASS_SPACE` too. This is the dispatcher's **RAM budget in bytes**. Its default of `107374182400` (100 GiB) exceeds the 32 GiB container limit. Reduce it to leave room for database processes and workers. `OVERPASS_FASTCGI_PROCESSES` defaults to four. See the [image settings](https://github.com/wiktorn/Overpass-API#configuration).

```bash
openmapx data download osm europe/germany
openmapx data convert overpass europe/germany
openmapx services enable overpass
openmapx services start overpass
openmapx services logs overpass --follow
```

Conversion produces `infra/docker/data/osm-bz2/data.osm.bz2`. Repeat it when replacing the source for a new import. Leave room for that archive, the original extract, replication and the database at `infra/docker/data/overpass/db`. Initial import can take hours. The container's startup grace period is two days.

After import, check a populated area in your coverage and inspect the OSM base timestamp.

```bash
curl -fsS http://127.0.0.1:8082/api/status
curl -fsS --get \
  --data-urlencode 'data=[out:json];node[amenity=cafe](52.5,13.3,52.6,13.5);out 5;' \
  http://127.0.0.1:8082/api/interpreter
```

Apply the changed selection with `openmapx services start api`. For a fresh import, first stop queries and the Overpass service. Preserve the previous database in a separate directory and confirm space for both. Start with an empty `db` directory and the new converted input. If import fails, stop the service before restoring the original directory. Keep both until queries and replication work and the recovery window has passed.

## Moving from Overpass

1. Keep Overpass running and select it as primary. Prepare and verify regol-server on port 8084.
2. Switch the primary to `auto` or `regol-server`. Test through OpenMapX. If the results are wrong, switch back to Overpass.
3. [Apply the selection to OpenConditions](#openconditions) if installed. Check a feed before retiring Overpass.
4. Stop Overpass before removing it from the selection. With the CLI, run `openmapx services stop overpass`, `openmapx services disable overpass`, then `openmapx services start api`. Check `openmapx services selected` for remaining dependencies.

### Verify an uncached application query

With routing enabled, substitute your hostname and a point in the extract you have not queried in the last week. The landmarks cache rounds coordinates to four decimal places.

```bash
curl -fsS https://maps.example.org/api/integrations/routing/navigation/landmarks \
  -H 'Content-Type: application/json' \
  --data '{"points":[{"lat":52.5203,"lon":13.4051}]}'
```

Check for a `candidates` array in the first result and an unset or false `unavailable` flag. A cached or fallback answer can look identical. Check the API logs for `osm query fell back` or the `openmapx_osm_query_fallback_total` metric. A failed engine can be skipped for 60 seconds. Confirm the request reached the intended engine before retiring the old one.

## OpenConditions

For [OpenConditions](./openconditions.md), the `platform-service:overpass` grant gives ingest workers only the enabled built-in engines in order. This overrides worker settings and excludes the API's custom URL and community engines. With no permitted engine, `OVERPASS_URLS` contains `http://127.0.0.1:1` to prevent an implicit public default.

After changing selection or order, run `openmapx services start openconditions-ingest` on the host, adding any enabled `openconditions-ingest-heavy` worker. A restart keeps the previous addresses and networks. Check an [approved feed](./openconditions.md#check-the-feeds) such as `osm-parking` inside the extract.

On upgrades from a single-URL worker, use OpenConditions 0.10.0 or later for ordered fallback. Run `openmapx services start regol-server` on the host so existing containers join the engine network. Remove any `openmapx-regol-server` or `openmapx-overpass` entries added to `OPENCONDITIONS_EGRESS_ALLOWED_HOSTS` solely for interpreter access. A broad hostname exception trusts the host for every feed.
