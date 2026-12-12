---
title: Self-hosting OSM queries with regol or Overpass
description: Choose a local OSM query engine, prepare its data, and control access to public Overpass servers.
sidebar_position: 4
---

# Self-hosting OSM data queries

OpenMapX uses Overpass QL to find places, navigation landmarks, nearby stops,
hiking routes and other OpenStreetMap features. You can run either built-in
engine or both. Complete [Getting started](../install/getting-started.md)
first. The examples assume a running data-manager and a single regional extract.

| Feature                         | Integration             |
| ------------------------------- | ----------------------- |
| POI and category search         | `poi-overpass`          |
| Nearby transit features         | `transit-overpass`      |
| Navigation alerts and landmarks | `routing`               |
| Hiking routes                   | `overlay-hiking`        |
| Harbour facilities              | `overlay-nautical`      |
| Neighbourhoods                  | `geocoding`             |
| Winter sports                   | `overlay-winter-sports` |

## Choose an engine

| Consideration            | regol (`regol-server`)                                                                   | Overpass (`overpass`)                                    |
| ------------------------ | ---------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Container memory ceiling | 8 GiB                                                                                    | 32 GiB                                                   |
| Storage                  | One PBF, two retained Geo-Object Libraries (GOLs), space for a new build and spill files | PBF, converted XML, database and replication workspace   |
| Initial preparation      | A 218 MB Düsseldorf PBF took 4 seconds to index in a local test                          | Imports can take hours or longer depending on the region |
| Freshness                | Rebuilds after you replace and relink the extract                                        | Can apply daily replication diffs                        |
| Query support            | The subset of Overpass QL used by OpenMapX                                               | General Overpass QL                                      |

Choose regol for a regional snapshot you refresh yourself. Choose Overpass
if you need replication or run other QL queries. A successful empty answer
ends the search, even if a different engine covers the requested area.

In a local comparison on the same 13 MB extract around Neuss, 15 query shapes
returned identical element sets and way and member geometry. Centres differed
by at most about 1 cm. Six relations crossing the extract boundary had a
synthetic missing-members tag that regol-server strips. This comparison used
queries supported by both engines at the time and excluded output limits,
tags-only output and ID filters. Data from different dates can differ.

## Engine order and public requests

Under **Settings → Map → OSM queries**, **Primary OSM query engine**
(`osmQuery.primaryEngine`) defaults to `auto`. OpenMapX tries regol-server,
Overpass, then eligible community engines in service ID order. Selecting
`overpass` or `regol-server` puts that engine first if enabled. A disabled
choice behaves like `auto`. This order applies across integrations.

**Allow public Overpass API** (`osmQuery.allowPublicOverpass`) is **on by
default**, including on self-hosted installations. If there is no local engine
or the local engines cannot answer, the API may send a query to overpass-api.de
and then overpass.kumi.systems. Depending on the feature, the query can include
map bounds, coordinates along a route or search terms. The privacy page keeps
both conditional disclosures visible while a capable integration is enabled.

Turn the switch off **before** an import or outage if queries must stay off
both public hosts. With no enabled engine, a configured `OVERPASS_URL` at
another host can still receive queries. Without one, queries are unavailable.
Harbour facilities always require a local engine. See the
[environment overrides and permission rules](../install/configuration.md#osm-query-engines).

With local engines, the chain has 45 seconds in total and each attempt has at
most 35 seconds. Connection failures, HTTP 408, 502, 503 or 504, hop timeouts and
rate limiting (429) can advance to the next engine. An unavailable engine can
be skipped for 60 seconds. A duplicate query or redirect permits only local
retries. A public `duplicate_query` response therefore stops before the
mirror. A 400 marked by regol-server permits one final attempt on local
Overpass if it is next. A result with a runtime remark ends the chain.

Look for `osm query fell back from <from> to <to>: <reason>` in API logs and
`openmapx_osm_query_fallback_total{from,to,reason}` in metrics. These record
transitions and cooldown skips without query text.

## Enabling regol-server

[regol-server](https://github.com/OpenMapX/regol-server) runs on Linux amd64
and uses [regol](https://github.com/regol-gis/regol) (Apache-2.0) to build a
GeoDesk GOL from one PBF. It has **no authentication**. Keep the Docker
network and host trusted. Only trusted clients should reach port 8080.
The host publishes it on `127.0.0.1:8084`. Do not proxy it publicly.

For a live instance, prefer the [admin panel](../administration/services-administration.md#service-selection).
With the extract in place, add `regol-server` alongside your existing roots in
**System → Deployment** and choose **Save Selection**. The committed apply
updates the running API's engine list. In **System → Services**, choose
**Start** or **Apply changes** for regol-server to link the data and start it.

For the CLI path, run these commands from the instance directory as the deployment user.
OpenMapX creates the private index directory with mode `0700` and runs
regol-server with the deployment's `UID` and `GID` from `infra/docker/.env`.

```bash
openmapx data download osm europe/germany
openmapx services enable regol-server
openmapx data link
openmapx services start regol-server
curl -sS http://127.0.0.1:8084/api/status
# After the readiness checks below, apply the new selection to the API.
openmapx services start api
```

Starting just regol-server leaves the running API on its previous selection.
`openmapx services start api` renders the configuration and lets Compose
recreate the API with the changed engine list. Plan for a brief interruption
on a single API instance. An in-place restart does not apply the new environment.

Skip the download if you already have the desired extract. Wait for the
download to finish before linking. `data/osm` must contain exactly one regular
file. The data manager hardlinks it under `data/.inputs/regol-server/osm-pbf`
and the container reads it at `/osm/data.osm.pbf`. The deployment user must
be able to read the file. The input mount is read-only. No conversion or CLI
build is needed.

Reserve `infra/docker/data/regol-server` (mounted at `/var/lib/regol`) for
one server. If you reuse an existing directory, make sure the deployment user
owns it and can write to it. Use trusted parent directories and a local
filesystem supporting file locks, hardlinks and durable rename. Never modify
a mapped GOL. The index is derived data and excluded from volume backups.

### Readiness and refresh

Until the first index is ready, `/healthz`, `/api/status` and queries return 503. The Docker health check has a six-hour startup grace period. Check
`regol: data` for the source timestamp (file modification time if marked),
`regol: gol` for the serving generation and `regol: build` for progress or
failure. Once ready, verify a known area in your extract, for example Berlin
in the Germany extract.

```bash
curl -fsS http://127.0.0.1:8084/healthz
curl -fsS --get --data-urlencode 'data=[out:json];node[amenity=cafe](52.5,13.3,52.6,13.5);out 5;' \
  http://127.0.0.1:8084/api/interpreter
```

To refresh, download a replacement for the same region and run
`openmapx data link` again. Never overwrite the linked file in place.
The server checks the file every 300 seconds by default
(`REGOL_SOURCE_POLL_SECONDS`). A missing file during
relinking leaves the current index in service. After two stable observations
of a changed file, a child builds the next GOL while queries use the current
one. After validation, new queries use the replacement. No daily diffs or
scheduled downloads run for regol.

### Sizing and troubleshooting

- Allow **at least 2.5 times the PBF size free** before each build, in addition
  to the current and previous GOLs. Allow extra space for spill files. The
  218 MB Düsseldorf test produced a 387 MB index and peaked at 1.46 GB RSS.
  With a 384 MiB build threshold it took 30.7 seconds and peaked at 603 MB.
  Measure your own region before choosing a limit.
- `REGOL_BUILD_MEMORY_MIB` controls when the builder spills to disk. It defaults
  to 60% of the container memory limit, or 2048 MiB if unlimited. Peak memory
  can exceed it. Leave room for queries and the server. An out-of-memory kill
  can stop both processes.
- The build watchdog (`REGOL_BUILD_TIMEOUT_SECONDS`) defaults to six hours.
  Failed builds keep the serving index and retry after five minutes, doubling
  to six hours. Check `openmapx services logs regol-server`, directory ownership,
  available disk and the [service settings](../administration/services-administration.md).
- Startup tries `state.previous.json` if `state.json` or its GOL is unreadable.
  If both are invalid, stop the service and restore a known-good manifest and
  matching GOL together. Inspect leftover generations and staging directories
  offline before removing anything. File names alone do not establish freshness.

## Moving from Overpass

1. Keep Overpass running and select `overpass` as primary. Decide whether
   public requests are acceptable. [Enable regol-server](#enabling-regol-server)
   using the admin apply path for a live migration. If you use the CLI, include
   the API step even if port 8084 already answers.
2. Check the data timestamp and representative queries on port 8084. Switch
   the primary to `auto` or `regol-server` and leave Overpass available as a
   fallback. Check for an environment override if your choice has no effect.
3. [Verify an uncached application query](#verify-an-uncached-application-query)
   before retiring Overpass. If verification fails, switch back to `overpass`
   while you investigate.
4. If you use [OpenConditions](#openconditions), apply the new selection to
   ingest and verify a feed before retiring Overpass. Stop Overpass before removing its root
   and saving the selection in the admin panel. With the CLI, run
   `openmapx services stop overpass`, `openmapx services disable overpass`,
   then `openmapx services start api` again. Confirm with
   `openmapx services selected` that no dependency still selects Overpass.

### Verify an uncached application query

With the routing integration enabled, choose a point inside your extract that
you have not queried in the last week. Landmarks are cached per point rounded
to four decimal places. Use the same coordinates in both commands below,
without trailing zeros.

On the Linux Docker host with packet capture permission, use TShark to
confirm that the API sends this query to regol. This prints only the method,
path and host. Stop it after the check.

```bash
tshark -n -l -i any -f 'tcp dst port 8080' -d tcp.port==8080,http \
  -Y 'http.host == "openmapx-regol-server:8080" && urlencoded-form.value contains "around:150,52.5203,13.4051"' \
  -T fields -e http.request.method -e http.request.uri -e http.host
```

The fallback warning is logged at `warn`, so make sure the API's `LOG_LEVEL`
is `warn` or more verbose. In a second terminal, follow new API log lines
before you send the query:

```bash
openmapx services logs api --tail 0 --follow
```

Then run the application query in a third terminal with your instance URL.

```bash
curl -fsS https://maps.example.org/api/integrations/routing/navigation/landmarks \
  -H 'Content-Type: application/json' --data '{"points":[{"lat":52.5203,"lon":13.4051}]}' |
  jq -e '.results[0] | (.unavailable != true) and (.candidates | type == "array")'
```

Require all three signals together. TShark shows `POST /api/interpreter` on
`openmapx-regol-server:8080`, jq prints `true`, and the followed API log shows
no `osm query fell back` line while the query runs. Any fallback line means
regol did not answer, even if jq passed because Overpass did. If you scrape
metrics, `openmapx_osm_query_fallback_total` must not change during the check.
A cached answer can pass the jq check without reaching either engine. If there
is no matching POST, retry with a different point and check the API selection.

## OpenConditions

The existing `platform-service:overpass` grant connects each ingest service
to **one local engine**. With both enabled, `auto` chooses regol-server.
With only one enabled, that engine wins regardless of the preference.

| Selected built-in | Ingest `OVERPASS_URL`               | Docker network added by the grant |
| ----------------- | ----------------------------------- | --------------------------------- |
| regol-server      | `http://openmapx-regol-server:8080` | `openmapx-ext-regol-server`       |
| Overpass          | `http://openmapx-overpass:80`       | `openmapx-ext-overpass`           |
| Neither           | `http://127.0.0.1:1` (disabled)     | None                              |

This replaces the service setting and any
`SERVICE_OPENCONDITIONS_INGEST_OVERPASS_URL` override, including the equivalent
for the heavy worker. The grant never sends ingest to a public host, an API
override or a community engine. **Allow public Overpass API** controls the API
only. An unavailable engine causes the ingest query to fail locally.
Standalone OpenConditions and containers still running with the old
configuration can use the public default at overpass-api.de.

After upgrading or changing the primary engine or selection:

1. Save the settings and apply the deployment in the admin panel. Apply
   changes to an existing regol-server container so it joins its new network.
   Wait for the selected engine to become ready.
2. With older ingest images (including 0.9.0), add the selected hostname
   (`openmapx-regol-server` or `openmapx-overpass`) to
   `OPENCONDITIONS_EGRESS_ALLOWED_HOSTS` on each ingest service. This trusts
   the host for all feeds. Remove that entry once the image supports
   `OPENMAPX_OSM_QUERY_ENGINE` and direct interpreter requests.
3. Use **Apply changes** on `openconditions-ingest` and, if enabled,
   `openconditions-ingest-heavy`. A restart keeps the old URL and network.
   Verify a feed such as `osm-parking` inside the extract and check ingest logs.

The CLI uses the primary from the last admin configuration apply, or `auto`
for older configurations. `OSM_QUERY_PRIMARY_ENGINE` in `infra/docker/.env`
takes precedence.

## Enabling Overpass

```bash
openmapx services enable overpass
```

Prepare the data and replication settings below before starting. The image has
no separate CLI build hook; it imports on first startup with `OVERPASS_MODE=init`.
The manifest gives its health check a two-day startup grace. That is a bounded
grace period, not a guarantee every import will finish within it.

### Preparing the data

For Germany:

```bash
openmapx data download osm europe/germany
openmapx data convert overpass europe/germany
```

Conversion writes bzip2-compressed OSM XML to
`infra/docker/data/osm-bz2/data.osm.bz2`. `OVERPASS_REGION` or `OPENMAPX_REGION`
can supply the omitted positional region. This conversion is separate from
`data update` and must be repeated when replacing the source PBF.

Set the replication URL for the imported extract in `.env`:

```dotenv
OVERPASS_DIFF_URL=https://download.geofabrik.de/europe/germany-updates/
```

The manifest's default is the **planet** daily replication feed. Do not apply it
unexamined to a regional database: it can pull changes from outside the intended
scope. Use a feed compatible with the extract and its replication state.

Then link and start:

```bash
openmapx data link
openmapx services start overpass
openmapx services start api
openmapx services logs overpass --follow
```

The converted input is mounted read-only at `/osm`; the live database is a
writable bind mount at `infra/docker/data/overpass/db`. Initial import can take
hours or longer. Wait for completion and query-level checks before directing
production workload to it.

### Resource cost

The manifest's container memory ceiling is 32 GiB. Database size and import time
vary with region, metadata, areas, and replication. There is no measured
country/continent/planet capacity guarantee in the manifest. Use SSD storage,
reserve import headroom, and monitor actual growth.

`OVERPASS_SPACE` is the dispatcher's available **RAM budget in bytes**, not a
database disk-size limit. The manifest default is `107374182400` (100 GiB),
which exceeds the 32 GiB container ceiling. Set a budget that fits your container
and leaves room for the database processes and workers; raising it does not
allocate more host memory. See the
[image's configuration reference](https://github.com/wiktorn/Overpass-API#configuration).

`OVERPASS_FASTCGI_PROCESSES` defaults to `4`. More workers can increase concurrent
memory and CPU pressure. The manifest sets a 300-second maximum FastCGI timeout.
Apply `.env` changes with `openmapx services start overpass`; an in-place
restart does not reload the environment.

### Verifying it works

Host loopback port `8082` maps to internal port 80. Use encoded query data so
curl does not interpret Overpass brackets as URL globbing:

```bash
curl --fail --silent --show-error --get \
  --data-urlencode 'data=[out:json];node(1);out;' \
  http://localhost:8082/api/interpreter
```

That confirms the interpreter answers, but node 1 may be outside your extract.
Query a known populated area in your coverage:

```bash
curl --fail --silent --show-error --get \
  --data-urlencode 'data=[out:json];node[amenity=cafe](52.5,13.3,52.6,13.5);out;' \
  http://localhost:8082/api/interpreter | jq '.elements | length'
curl --fail --silent --show-error http://localhost:8082/api/status
```

Replace Berlin's bounds if needed. An empty result can indicate missing coverage,
valid absence, incomplete import, or a failed query; inspect logs and replication
state. The interpreter response includes the OSM base timestamp. `/api/status`
reports dispatcher/load information and is not a substitute for checking data age.

For a deliberate fresh import, stop queries first and keep the previous database
until the replacement is verified. With enough disk for both and no existing
`db.before-reimport` directory:

```bash
openmapx services stop overpass
mv infra/docker/data/overpass/db infra/docker/data/overpass/db.before-reimport
mkdir -p infra/docker/data/overpass/db
openmapx data download osm europe/germany
openmapx data convert overpass europe/germany
openmapx data link
openmapx services start overpass
```

Confirm replication settings still match. If the new import fails, stop Overpass
and restore the saved directory under the original path before restarting. Do
not delete either database while its container is running. Remove the saved copy
only after query and update checks pass and the recovery window is complete.

## Where to go next

See [Map layers and overlays](../features/map-layers.md),
[Preparing data](../install/preparing-data.md), and
[Cost optimization](./cost-optimization.md) for related workloads.
