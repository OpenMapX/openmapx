---
title: Configure OpenStreetMap queries
description: Choose regol or Overpass, limit public requests, refresh an extract and verify which engine answers.
---

# Configure OpenStreetMap queries

OpenMapX uses OpenStreetMap (OSM) queries for nearby places, transit stops, landmarks along a route, hiking trails and other map features. These requests are separate from [address search](./geocoders.md) and [base map tiles](./map-tiles.md).

## Engine order and public requests

**Admin → Settings → Map → OSM queries → Allow public Overpass API** is **on by default**. Queries can include map bounds, coordinates along a route or search terms. For regular application traffic, [run your own engine](https://dev.overpass-api.de/overpass-doc/en/preface/commons.html). Keep OpenStreetMap credits visible.

- With local engines enabled, OpenMapX can fall back to `overpass-api.de` and then `overpass.kumi.systems` if local requests fail or the [local extract does not cover the area](#coverage-of-the-local-extract).
- Without local engines, the API uses `OVERPASS_URL` alone. The managed deployment sets this to `https://overpass-api.de` by default. An API running without that variable can try both public servers.

Turn off the switch **before** imports or maintenance if you want to exclude these hosts. `OSM_QUERY_ALLOW_PUBLIC_OVERPASS` overrides the panel. Check `OVERPASS_URL` too. When there is no local engine, a different configured host can still receive requests. Without any permitted endpoint the queries become unavailable. Harbour queries require a local engine.

**Primary OSM query engine** (`OSM_QUERY_PRIMARY_ENGINE`) defaults to `auto`. It tries enabled engines in this order.

1. [regol-server](#enabling-regol-server) for a regional snapshot you refresh by replacing the extract. It supports the subset of Overpass QL used by OpenMapX.
2. [Overpass](#enabling-overpass) for general queries or regular replication.
3. Eligible community engines in service ID order.

Selecting a specific built-in engine moves it first while enabled. All integrations share this order. An unavailable or rate-limited engine can trigger fallback. A successful empty answer from an engine that covers the area ends the search. Check [OpenConditions](#openconditions) separately after changes.

### Coverage of the local extract

regol-server answers only from the one extract in `infra/docker/data/osm/`. When Data Manager downloads an extract, it also fetches the region's boundary from Geofabrik, the `.poly` file beside the extract, and records it. Data Manager reports which of its recorded extracts is the file in that directory, and every 10 minutes the API takes that extract's boundary. regol-server then answers only queries whose area lies wholly inside the boundary.

- **Outside the boundary:** the query skips regol-server. It goes to the next enabled engine, or to the public servers if **Allow public Overpass API** is on. With no other permitted engine the query is reported as unavailable, not as an empty result. For example, a Germany extract never answers a query in Tokyo or Prague with an empty list.
- **Partly outside:** the query goes to the next enabled engine or the public servers first, within the first 30 of its 45 seconds. If none of them may be asked or none answers, including a refused or redirected public request, regol-server answers. Its result is then marked as incomplete internally and not kept in the navigation caches. Features do not show that mark yet.

The engines are asked as before when:

- the request has no area, such as a hiking route fetched by its relation;
- the boundary is unknown. This applies to Overpass, which answers from the database it imported, and to community engines. It also applies when the directory holds no extract or more than one, to the planet file, a file that is not a Geofabrik region, a boundary Geofabrik could not deliver and an extract downloaded by an earlier OpenMapX version. Run `openmapx data download osm <region>` again to record the boundary. An unchanged extract is not downloaded again.

## Run regol-server {/* #enabling-regol-server */}

[regol-server](https://github.com/OpenMapX/regol-server) runs on Linux amd64. Keep it on trusted networks. **It has no authentication.** The default host port is loopback `127.0.0.1:8084`. Never expose it through a public proxy.

Start from the [instance directory](../install/getting-started.md). Use one regular file under `infra/docker/data/osm/`, readable by the deployment user. Skip the download if the right extract is already there. Reserve `infra/docker/data/regol-server` for one server on a local filesystem supporting locks, hardlinks and durable rename. The deployment user must own the directory and be able to write to it.

```bash
openmapx data download osm europe/germany
openmapx services enable regol-server
openmapx services start regol-server
curl -sS http://127.0.0.1:8084/api/status
```

On a live installation, verify the [selection](../install/managing-services.md#service-selection) in **Admin → System → Deployment**. For a migration, [keep Overpass first](#moving-from-overpass) until testing is complete.

### Readiness and refresh

While building the first index, status, health and query requests return HTTP 503. Check `regol: data` for the source timestamp, `regol: gol` for the active index and `regol: build` for progress or failure. Once ready, query an area in your extract. This example looks for cafés in Berlin.

```bash
curl -fsS http://127.0.0.1:8084/healthz
curl -fsS --get \
  --data-urlencode 'data=[out:json];node[amenity=cafe](52.5,13.3,52.6,13.5);out 5;' \
  http://127.0.0.1:8084/api/interpreter
```

Expect matching nodes in `elements`. For the CLI installation, run `openmapx services start api` after verifying the index. This can briefly interrupt the API. Starting only the new engine leaves the previous API selection in place.

To refresh, download a replacement for the same region and run `openmapx data link`. Never overwrite the linked file in place or modify a mapped index. The server checks every 300 seconds by default. After two stable observations, it builds the replacement while the active index serves requests. Run `openmapx check` to verify the active index, source timestamp and build state. A failed rebuild produces a warning while the previous index still answers queries. No scheduled download or daily replication runs for regol.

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

Check for a `candidates` array in the first result and an unset or false `unavailable` flag. A cached or fallback answer can look identical. Check the API logs for `osm query fell back` or the `openmapx_osm_query_fallback_total` metric. The reasons `outside-coverage` and `partial-coverage` mean the queried area was wholly or partly outside regol-server's extract. A failed engine can be skipped for 60 seconds. Confirm the request reached the intended engine before retiring the old one.

## OpenConditions

The `platform-service:overpass` grant gives ingest workers the enabled built-in engines in order, followed by the two public servers when permitted. This overrides worker settings and excludes the API's custom URL and community engines. With no permitted engine, `OVERPASS_URLS` contains `http://127.0.0.1:1` to prevent an implicit public default. Public requests can include grid cells, import bounds or sensor coordinates.

After changing selection, order or public access, run `openmapx services start openconditions-ingest` on the host, adding any enabled `openconditions-ingest-heavy` worker. A restart keeps the previous addresses and networks. Check a feed such as `osm-parking` inside the extract.

On upgrades from a single-URL worker, use OpenConditions 0.10.0 or later for ordered fallback. Run `openmapx services start regol-server` on the host so existing containers join the engine network. Remove any `openmapx-regol-server` or `openmapx-overpass` entries added to `OPENCONDITIONS_EGRESS_ALLOWED_HOSTS` solely for interpreter access. A broad hostname exception trusts the host for every feed.
