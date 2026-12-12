---
title: Self-hosting geocoders
description: Prepare Photon, Tachyon, Nominatim, or Pelias and configure the geocoding provider chain.
sidebar_position: 2
---

# Self-hosting geocoders

Choose a local engine for name/address search, then configure its companion
integration in OpenMapX. Complete [Getting started](../install/getting-started.md)
first; the commands below assume a healthy core stack and data-manager.

Start with one engine that meets your coverage and query needs. Photon and
[Tachyon](#tachyon) can also back each other up within one integration. See
[Search and autocomplete](../features/search.md) for user behavior.

## Choosing an engine

|                           | **Photon**                          | **Nominatim**                     | **Pelias**                                                               |
| ------------------------- | ----------------------------------- | --------------------------------- | ------------------------------------------------------------------------ |
| Best at                   | Search-as-you-type                  | Completeness, reverse, enrichment | Composite/modular geocoding                                              |
| Setup                     | One container                       | One container                     | Four containers                                                          |
| Getting data              | Auto-downloads a prebuilt index     | Imports OSM on first boot         | Multi-step build pipeline                                                |
| Build step                | None                                | None (self-imports)               | `openmapx services build pelias`                                         |
| Memory ceiling (manifest) | 8 GiB                               | 64 GiB                            | 4 GiB Elasticsearch; other runtime services have no fixed manifest limit |
| Disk (planet)             | dataset-dependent                   | dataset-dependent                 | dataset-dependent                                                        |
| Reverse geocoding         | Yes                                 | Yes (also powers enrichment)      | Yes                                                                      |
| Updates                   | Re-downloads the index periodically | Built-in OSM replication          | Re-import                                                                |
| Public default            | Komoot's instance                   | The OSM instance                  | No public hosted default                                                 |

Manifest memory limits are ceilings, not measured RAM requirements. Dataset
size, import workspace, refresh strategy, and source density determine capacity.
The repository does not establish fixed planet database sizes or import times;
plan and measure the selected dataset before an unattended import.

## Pointing the app at your geocoder

Configure the provider in the admin panel after preparing the service:

1. Enable `geocoding-photon` for Photon or Tachyon, `geocoding-nominatim` for
   Nominatim or `geocoding-pelias` for Pelias.
2. Put the provider in the chain. The `geocoding` integration takes a
   **provider order** (config key `providerOrder`, or
   `INTEGRATION_GEOCODING_PROVIDER_ORDER` as a comma-separated list): the
   integration ids of the geocoders to ask, tried left to right. Only listed
   geocoders are asked. The default is `geocoding-maptiler`; set it to your
   engine, for example `geocoding-photon` or
   `geocoding-photon,geocoding-maptiler`.

The adapters use their matching local services first. With no matching service
they select one URL in order of precedence, using the integration's `endpoint`
setting, the operator URL in the API environment, then the public default
(Komoot for Photon, the OSM instance for Nominatim). Pelias has no public
default. Within integration config, `INTEGRATION_GEOCODING_<NAME>_ENDPOINT`
wins over the admin value.

### Choosing between Photon and Tachyon

In **Photon Geocoding → Configuration**, set **Preferred local geocoder**
(`primaryEngine`). This applies to search, autocomplete and reverse lookups.

| Selected services  | First choice                                                     | On error or no results                             |
| ------------------ | ---------------------------------------------------------------- | -------------------------------------------------- |
| Photon and Tachyon | Preferred engine (Photon by default)                             | Other local engine                                 |
| Photon only        | Photon                                                           | No alternate                                       |
| Tachyon only       | Tachyon                                                          | Explicit non-Komoot Photon endpoint, if configured |
| Neither            | One of `endpoint`, `PHOTON_URL`, or public Photon, in that order | No alternate                                       |

With Tachyon alone, check **Photon endpoint URL** and the API's `PHOTON_URL`
before enabling it. An explicit alternate can receive your searches and
coordinates. Leave both unset to skip that alternate. The next provider in
`providerOrder` can still receive the request. The integration checks the first
engine's `/status`. A healthy alternate can answer while that check fails.

OpenMapX never adds public Photon as an alternate. The table uses the selection
the API sees. If the operations agent is unavailable at API startup, the API can
temporarily use an older selection from its container. If that selection has
neither local service and no URL is configured, searches can reach public Photon
until the API recovers the applied selection.

Geocoding calls are proxied through the API server. The upstream receives the
query and server address; review its request-data handling before using it.

### Geocoders and code catalogs are separate

The geocoder handles ordinary names, addresses, and reverse lookups. Specialist
airport/transit codes and OSM references also use `search-suggestions`. Changing
the general provider chain does not replace those catalogs. See
[Search and autocomplete](../features/search.md) and the
[Entur guide](../developer/entur-geocoder.md) for regional provider configuration.

:::caution[Public endpoints have separate usage policies]
A built-in fallback URL is not permission to send unrestricted traffic. In
particular, the [public Nominatim policy](https://operations.osmfoundation.org/policies/nominatim/)
limits an application's aggregate load to at most one request per second and
forbids autocomplete. Use a local or contracted provider for autocomplete and
higher volume. Retain attribution and review the policy of every hosted fallback.
:::

## Photon

Photon downloads a prebuilt index derived from Nominatim data. It consumes no
source data from data-manager and has no CLI build step.

Enable and start:

```bash
openmapx services enable photon
openmapx services start photon
```

On first boot the container downloads the selected index (`planet` by default) into its
bind-mounted data directory (`data/photon/`) and stays in Docker's `starting`
state until it's ready. Allow time for both download and extraction; index size and bandwidth vary. Watch it:

```bash
openmapx services logs photon --follow
```

Subsequent starts reuse the cached index.

By default Photon pulls the full planet index regardless of
region. To download a smaller country index instead, set `PHOTON_REGION` (a
region supported by the upstream index provider, such as `germany`) in `infra/docker/.env`, then re-render and apply:

```bash
# infra/docker/.env
PHOTON_REGION=germany
```

```bash
openmapx compose render
openmapx services start photon
```

The container has an 8 GiB memory ceiling. Measure use for your index and query
volume, and budget refresh workspace. See the Photon row in [Requirements](../install/requirements.md).
The index is refreshed automatically on a long interval (`UPDATE_INTERVAL`,
720 hours/30 days by default) using the `PARALLEL` strategy. It downloads the new
index alongside the old one and replaces it when ready. Monitor failures and
index age; scheduled refresh does not guarantee freshness. For disk sizing, a `PARALLEL` refresh briefly needs room
for two copies of the index, so size the volume for roughly double the planet
footprint if you let updates run unattended.

Enable `geocoding-photon` and add it to the provider order as described above.

## Tachyon

[Tachyon](https://github.com/marselnenaj/tachyon/tree/v0.1.29) (MIT) reads
memory-mapped country indexes. It uses [OpenStreetMap data](https://www.openstreetmap.org/copyright)
(ODbL 1.0) from GraphHopper's Photon dumps. Searches stay off the dump server.
Ranking can differ from Photon. Tachyon uses zoom but ignores the bias scale.
It accepts English, German, French, Italian and local names. The integration
uses the base language for regional variants and local names for other languages.

### Prepare a country index

Build at least one shard **before** starting the service. Run the following in
Bash as the deployment user from the instance directory on the Docker host.
Pick a current dated JSONL dump with its matching checksum in the
[Germany directory](https://download1.graphhopper.com/public/europe/germany/)
and replace the example date. For another country change the directory, file
name and two-letter code together. Use the same image as the installed service.

```bash
set -euo pipefail
image='ghcr.io/marselnenaj/tachyon:0.1.29@sha256:793a4223b1f2f142f994b7e2e0c27fa5222a5650da5e7e27d2aa2d8624f89a2a'
base=https://download1.graphhopper.com/public/europe/germany
dump=photon-dump-germany-release-261206.jsonl.zst
live="$PWD/infra/docker/data/tachyon"
mkdir -p "$live"
chmod 755 "$live"
stage=$(mktemp -d "$PWD/infra/docker/data/tachyon-build.XXXXXXXX")
curl -fSL "$base/$dump" -o "$stage/$dump"
curl -fsSL "$base/$dump.md5" -o "$stage/$dump.md5"
(cd "$stage" && md5sum -c "$dump.md5")

docker run --rm --network none --user "$(id -u):$(id -g)" \
  -v "$stage/$dump:/input.jsonl.zst:ro" -v "$stage:/data" \
  "$image" build --dump /input.jsonl.zst --only de --out /data --threads 4
test -s "$stage/de.idx"
chmod 644 "$stage/de.idx"
docker run --rm --network none --user "$(id -u):$(id -g)" -v "$stage:/data:ro" \
  "$image" info --data /data
```

Check the build output for unreadable lines and verify the country, data date
and entry count before installing. The server runs as UID 65534 and needs read
access. Keep the staging and live directories on the same filesystem.

```bash
if test -f "$live/de.idx"; then ln "$live/de.idx" "$stage/previous.idx"; fi
mv -f "$stage/de.idx" "$live/de.idx"
```

On first install, add `tachyon` in **System → Deployment**, save the selection
and start it in **System → Services**. Alternatively use the CLI and apply the
new selection to the API after checking readiness. This can briefly restart the API.

```bash
openmapx services enable tachyon
openmapx services start tachyon
curl -fsS --retry 30 --retry-connrefused --retry-delay 2 --max-time 5 \
  http://127.0.0.1:8789/health
openmapx services start api
```

Look for `ready: true`, the expected shard under `index.shards` and a successful
query inside its coverage. The upstream image has no shell or Docker health
probe. Use `openmapx check` or the HTTP endpoint. Enable
`geocoding-photon` and put it in the provider order.

### Refreshing and sizing

Repeat the build and rename for each update. GraphHopper publishes dated dumps
weekly. OpenMapX does not schedule downloads or builds. Never truncate or
overwrite a mapped file in place. Tachyon checks for changes every 30 seconds
and serves the previous index while opening the replacement. Check `reloads`,
`reloadFailed`, the data date and a sample result before deleting the stage
directory. After a failed reload, restore the previous file with
`mv -f "$stage/previous.idx" "$live/de.idx"` before restarting the container.

For scale, the 6 December 2026 Germany dump (2.37 GB compressed) produced a
673 MB shard in 8 minutes 51 seconds with four build threads on one Linux host.
The build container peaked at 4.85 GiB including file cache. The separate
serving container has a 2 GiB limit. Budget for the dump, staging, active
shards and memory during reload. Measure your own coverage and workload.

## Nominatim

Nominatim bundles its own PostgreSQL and imports an OpenStreetMap extract on
first start. There is no separate CLI build command.

That database has its own password, `NOMINATIM_DB_PASSWORD`. Set it in
`infra/docker/.env` before the first render; Nominatim does not render without
it. Generate it with `openssl rand -hex 32` and keep it different from
`POSTGRES_PASSWORD`. The image applies it when it first imports its database,
so changing it later takes effect only with a new import.

Nominatim _consumes_ an `osm-pbf`, so download the
extract and link it into place before starting:

```bash
openmapx data download osm europe/germany   # or "planet" for worldwide
openmapx services enable nominatim
openmapx compose render
openmapx data link
openmapx services start nominatim
```

The link step supplies `data.osm.pbf` under the container's input mount. The
first start imports that extract into Nominatim's database. A large import can
outlast the ten-minute health-check startup grace. Follow the logs and query
readiness instead of treating grace expiry as proof of failure:

```bash
openmapx services logs nominatim --follow
```

The manifest sets a 64 GiB memory ceiling. This is not a measured import peak
or a promise that any country or planet import fits. Include database, flat-node,
input, and temporary storage in the capacity budget. A few import knobs live in `infra/docker/.env`:

```bash
# infra/docker/.env
NOMINATIM_THREADS=8                 # import parallelism
NOMINATIM_IMPORT_WIKIPEDIA=true     # importance ranking from Wikipedia
```

The manifest currently fixes `IMPORT_STYLE=full`, `REVERSE_ONLY=false`, and a
planet daily replication URL in the container environment. These fields are not
exposed in a service configuration schema; inventing a `SERVICE_NOMINATIM_*`
override does not change them. For a regional deployment, review replication
compatibility and growth before leaving updates unattended. A custom replication
configuration is host maintenance beyond the currently exposed controls; see
[Nominatim replication settings](https://nominatim.org/release-docs/latest/customize/Settings/#replication-update-settings).

Enable `geocoding-nominatim` and put `geocoding-nominatim` in the provider
order. A blank endpoint resolves to your service, falling back to the public OSM
instance. Because Nominatim also powers reverse geocoding and place enrichment
elsewhere in the stack, test both search and enrichment when changing its endpoint.

## Pelias

Pelias is a composite geocoder: a query API in front of Elasticsearch, fed by
both OpenStreetMap (addresses, venues, streets) and Who's On First
(administrative boundaries). Its API supports structured and
autocomplete queries and runs as **four
services**: `pelias` (the API), `elasticsearch`, `pelias-placeholder`, and
`pelias-pip`. The `pelias` preset bundles them.

Pelias has no public hosted fallback in this configuration. Run it locally or
configure an external instance you operate or contract for.

Download the OSM extract, then run the
Pelias build, which stages the PBF, downloads Who's On First, imports both into a
temporary Elasticsearch node, and builds the Placeholder database:

```bash
openmapx data download osm europe/germany   # or "planet"
openmapx services enable pelias
openmapx services build pelias --region europe/germany
```

The build writes its prepared data under `data/pelias/` (the OSM PBF, Who's On
First bundles, and the Placeholder SQLite store). It runs in an isolated,
temporary Compose project and tears that down when finished. The build must
not run while the runtime Pelias services are up. If they are, stop them first.

:::caution[Stop the consumers before rebuilding]
The build creates a replacement data tree and Elasticsearch index. It refuses
to run while `pelias`, `pelias-placeholder`, `pelias-pip`, **or `elasticsearch`**
is running. Stop the whole Pelias stack before rebuilding; the previous index
is kept on build failure, but consumers remain stopped until you start them. See [Preparing data](../install/preparing-data.md) for why builds and
live consumers don't mix.
:::

Start the runtime services:

```bash
openmapx compose render
openmapx data link
openmapx services start --preset pelias
```

The link step wires the Placeholder and PIP services to the data the build
produced; `data link` is what connects each consumer to its producer directory.
Elasticsearch must come up healthy before the API will serve; its manifest
declares that dependency, so the renderer orders startup for you.

Elasticsearch has a 4 GiB memory ceiling; the other runtime
containers and temporary build node need additional resources. The old and new
index coexist during preparation. See the Elasticsearch (Pelias backend) row in
[Requirements](../install/requirements.md). The managed refresh
re-runs the build against a newer extract.

Enable `geocoding-pelias` and put `geocoding-pelias` in the provider order.
Leave `endpoint` unset for the selected local service. For an external Pelias,
set the URL reachable from `api`; there is no public hosted Pelias fallback.

:::tip[Elasticsearch needs a kernel setting]
Elasticsearch refuses to start unless the host's `vm.max_map_count` is at least
`262144`. Set it on the Docker host with
`sudo sysctl -w vm.max_map_count=262144` (persist it in `/etc/sysctl.conf`).
:::

## Verifying

Once an engine is running, confirm the chain answers from it by searching in the
app and inspect the attribution beneath suggestions to identify the provider.
You can also check container health directly:

```bash
openmapx services status photon       # or another single service ID
openmapx check                        # one-shot status across the stack
```

To rule the orchestrator out and confirm the engine itself is serving, query its
host port directly. Each engine's port is the one its `service.json` binds to
`127.0.0.1`, so these commands run on the Docker host. Pick the
block for the engine you're running:

```bash
# Nominatim (host port 8088). Check status and a query in loaded coverage.
curl --fail --silent --show-error http://localhost:8088/status
curl --fail --silent --show-error 'http://localhost:8088/search?q=Berlin&format=jsonv2' | jq '.[0].display_name'
```

```bash
# Photon (host port 2322). This is also its container health probe.
curl --fail --silent --show-error 'http://localhost:2322/api?q=Berlin' | jq '.features[0].properties.name'
```

```bash
# Tachyon with the Germany shard, using the default host port
curl -fsS http://127.0.0.1:8789/health
curl -fsS 'http://127.0.0.1:8789/api?q=Berlin&limit=1' | jq '.features[0].properties'
```

```bash
# Pelias — note the API is on host port 4300 (container 4000). Check the
# backend first: Elasticsearch must be green/yellow before the API will serve.
curl --fail --silent --show-error http://localhost:9200/_cluster/health | jq '.status'
curl --fail --silent --show-error 'http://localhost:4300/v1/search?text=Berlin&size=1' | jq '.features[0].properties.label'
```

An empty result can mean absent coverage, valid absence, or incomplete
preparation. Inspect the selected region and logs; zero results alone do not
prove an import failure. A red Elasticsearch `status` means it never came up healthy; check
`vm.max_map_count` and disk space first (see the Pelias notes above).

## Switching

To switch engines, prepare and verify the replacement, enable its integration,
and change the provider order. Provider data stores are separate. With no
geocoder configured at all, the map, coordinate input, and Plus Codes still work;
you simply lose name and address suggestions until a provider is back in the
chain.

## Where to go next

- [Search & autocomplete](../features/search.md): how the provider chain,
  caching, and result shaping behave in the app.
- [Requirements](../install/requirements.md): the RAM and disk each engine
  needs, by region scale.
- [Managing services](../install/managing-services.md): the full vocabulary
  of `enable`, `render`, `start`, `build`, and `configure`.
- [Preparing data](../install/preparing-data.md): downloading OSM extracts
  and the build/link pipeline these engines feed on.
- [Service manifests](../developer/service-manifest.md): the schema behind
  every `service.json` referenced here.
