---
title: Configure address search
description: Choose a geocoder, configure search order, prepare local Photon, Tachyon, Nominatim or Pelias and test a known address.
---

# Configure address search

A geocoder turns names and addresses into coordinates and can look up an address for a point. For general address searches, OpenMapX asks only the providers listed in **Provider order**. The default is MapTiler alone. A key saved under **Settings → Map** does not configure search. MapTiler geocoding uses its own credential or the shared `MAPTILER_API_KEY` environment variable.

| Choose                  | When you need                                       | Setup                                          |
| ----------------------- | --------------------------------------------------- | ---------------------------------------------- |
| MapTiler                | Hosted address search                               | Obtain a key with geocoding access             |
| [Photon](#photon)       | Local search as you type                            | Download a prebuilt index                      |
| [Tachyon](#tachyon)     | Local search for selected countries                 | Build and refresh a file per country           |
| [Nominatim](#nominatim) | Local OpenStreetMap lookup and reverse geocoding    | Import an extract into a dedicated database    |
| [Pelias](#pelias)       | Addresses and places with Who's On First boundaries | Build an index and run four services           |
| [Entur](#entur)         | Norwegian place and transit-stop search             | Identify your application and choose a country |

The search box also asks [suggestion providers](./integration-directory.mdx#search-suggestions) independently. Even when all your geocoders run locally, transit suggestions can send text to Transitous, Entur or a configured DB RIS service. In the directory, select **Search suggestions** under **Function** to identify providers. Disable unwanted integrations before entering private queries.

Hosted lookups can send search text, coordinates, language and map location to the provider through the API. Review [data use](../administration/integrations-administration.md#data-use-policy) and retain the supplier and OpenStreetMap credits.

## Select the provider {/* #pointing-the-app-at-your-geocoder */}

For a local service, follow its setup section below and check its response. For a separate instance, check [endpoint precedence](../administration/integrations-administration.md#the-config-cascade).

1. Open **Admin → Integrations** and find the provider. For MapTiler, enter your [API key](https://cloud.maptiler.com/account/keys/) under **Credentials** in `geocoding-maptiler`. Check your plan's permitted uses, geocoding quota and key restrictions.
2. Enable the provider integration. For a managed local service, leave its endpoint empty. After changing the selection, run `openmapx services start api` from the instance directory. This can briefly interrupt the API.
3. Open **Geocoding → Configuration → Provider order**. Add the provider from **Available** and move it up. Remove providers that should never receive fallback queries. For host-managed configuration, set `INTEGRATION_GEOCODING_PROVIDER_ORDER` to a comma-separated list such as `geocoding-photon,geocoding-maptiler` and apply the API environment.
4. Type a known street name inside your coverage and check the credits under the suggestions. Select a result and check its position. Test a point on the map for reverse lookup.

For reverse lookup, managed Nominatim and Pelias use the recorded boundary of the current OSM extract. Test one point inside and one outside. Inside, a successful lookup with no address ends the search. Outside, OpenMapX skips that geocoder. A failure lets the next listed provider try. If no provider can answer, the map gets no address.

Keep the imported database or index aligned with the current extract when switching regions. OpenMapX cannot verify which file a running geocoder imported. Without a known boundary, an empty result can reach the next provider. The same applies to custom endpoints, hosted services and the separate Photon and Tachyon datasets.

Text searches and autocomplete can still reach the next listed geocoder on an empty answer. A location hint only affects ranking. Remove hosted providers that must never receive queries. OpenMapX caches reverse lookups for a day to save hosted quota. Nearby points on opposite sides of a known extract boundary use separate cache entries.

After a timeout, a connection outage or a server error, the [provider circuit breaker](../administration/monitoring.md#transit-provider-health) skips that geocoding integration for five minutes before allowing one retry. This applies across text search, autocomplete and reverse lookup.

If the results come from another provider, check the selected order, the provider's **Health** tab and the local query examples below. During a switch, keep the previous index until you have verified the replacement.

The order governs general geocoding. Separate lookups for OpenStreetMap references, place details and specialist codes can still use other sources. Check Geocoding's `nominatimUrl` and [OSM query settings](./osm-data-queries.md) for those requests. The optional `geocoding-motis` can send lookups to [Transitous](./transit-engines.md) when local MOTIS is unavailable or returns no match.

:::caution[Public geocoders have usage restrictions]

Without a local or configured endpoint, Photon and Nominatim can use public servers. [Komoot's Photon demo](https://github.com/komoot/photon#demo-server) permits only very occasional searches. The [public Nominatim policy](https://operations.osmfoundation.org/policies/nominatim/) prohibits autocomplete, requires application identification and attribution, and caps the entire application at one request per second. Do not select public Nominatim for search as you type.

:::

## Choose between Photon and Tachyon {/* #choosing-between-photon-and-tachyon */}

Both engines use [Photon Geocoding](./integration-directory.mdx#geocoding-photon) (`geocoding-photon`). Add it once to **Provider order**. If you run both, set **Photon Geocoding → Configuration → Preferred local geocoder** (`primaryEngine`). The choice applies to search, suggestions from this provider and reverse lookups.

| Local services     | First attempt                                   | On error or no match                            |
| ------------------ | ----------------------------------------------- | ----------------------------------------------- |
| Photon and Tachyon | Preferred engine (default Photon)               | Other local engine                              |
| Photon only        | Photon                                          | None                                            |
| Tachyon only       | Tachyon                                         | Explicit Photon URL outside `komoot.io`, if set |
| Neither            | Configured Photon URL or Komoot's public Photon | None                                            |

**Photon endpoint URL** takes precedence over the API's `PHOTON_URL`. With Tachyon alone, an explicit alternate can receive search text, map locations and coordinates. To avoid this, clear both settings, including any [environment override](../administration/integrations-administration.md#the-config-cascade). OpenMapX never adds public Photon as an alternate. Later providers in **Provider order** can still receive the request.

The table uses the selection applied to the API. If the API cannot verify the host’s selection files at startup, it temporarily uses the selection from when its container was created. With neither engine in that selection and no configured URL, searches can reach public Photon. Verify the applied selection before sending private queries.

The integration's **Health** check probes only the first engine's `/status`. If it fails but search still works, check the result's source and test [Photon](#photon) or [Tachyon](#start-and-test-tachyon) directly.

## Photon

Check the [engine order](#choosing-between-photon-and-tachyon) and set the region in `infra/docker/.env` **before the first start**. Photon defaults to `planet` independently of `OPENMAPX_REGION`. Choose a [region with a prebuilt index](https://github.com/rtuszik/photon-docker#available-regions).

```dotenv
PHOTON_REGION=germany
```

Run these commands from the instance directory on the Docker host. Watch the download and extraction, then leave the log view with Ctrl+C.

```bash
openmapx services enable photon
openmapx services start photon
openmapx services logs photon --follow
```

```bash
curl -fsS 'http://127.0.0.1:2322/api?q=Berlin'
```

Look for Berlin in `features` and [select](#pointing-the-app-at-your-geocoder) `geocoding-photon`. The default 720-hour refresh interval and parallel update strategy require space for both old and new indexes. Check disk space and the index region if startup stalls. The 8 GiB container limit does not establish how much capacity worldwide search needs.

## Tachyon

[Tachyon](https://github.com/marselnenaj/tachyon/tree/v0.1.29) uses one read-only index file (a shard) per country. Build it from a GraphHopper Photon dump without installing Photon. GraphHopper receives no search queries. Keep the [OpenStreetMap attribution](https://www.openstreetmap.org/copyright) for the data.

Ranking can differ from Photon. Tachyon uses the map zoom and ignores Photon's location bias scale. OpenMapX requests English, German, French or Italian by base language and uses local names for other languages.

### Prepare a country index

Build at least one shard **before starting Tachyon**. Run the commands in one Bash session as the deployment user, from the instance directory on the Docker host. You need `md5sum` and `jq`. The example reads the image and digest from your installed service.

Allow space for the dump, the build and both versions of the index. The server defaults to a 2 GiB memory limit. The build runs separately and can use more. For scale, one four-thread build for Germany used 4.85 GiB including file cache and produced a 673 MB index from a 2.37 GB download. Measure your own region before scheduling builds.

For a small test, choose a dated `release` dump with a matching `.md5` file in [GraphHopper's Andorra directory](https://download1.graphhopper.com/public/europe/andorra/). Replace `YYMMDD` with the six digits in its filename. For another country, change the directory, filename and two-letter country code together.

```bash
set -euo pipefail
country=ad
base=https://download1.graphhopper.com/public/europe/andorra
dump=photon-dump-andorra-release-YYMMDD.jsonl.zst
image=$(openmapx services get tachyon | jq -er '
  .container | .image + ":" + .tag + "@" + .digest')
live="$PWD/infra/docker/data/tachyon"
mkdir -p "$live"
chmod 755 "$live"
stage=$(mktemp -d "$PWD/infra/docker/data/tachyon-build.XXXXXXXX")
echo "Staging directory: $stage"
curl -fSL "$base/$dump" -o "$stage/$dump"
curl -fsSL "$base/$dump.md5" -o "$stage/$dump.md5"
(cd "$stage" && md5sum -c "$dump.md5")

docker run --rm --network none --user "$(id -u):$(id -g)" \
  -v "$stage:/data" "$image" build --dump "/data/$dump" \
  --only "$country" --out /data --threads 4
test -s "$stage/$country.idx"
docker run --rm --network none --user "$(id -u):$(id -g)" \
  -v "$stage:/data:ro" "$image" info --data /data
```

Check for unreadable lines, the expected country, data date and a plausible entry count. If any check fails, leave the live index alone. Otherwise, make the file readable by the server (UID 65534) and install it. Keep both directories on the same filesystem so the rename is atomic.

```bash
chmod 644 "$stage/$country.idx"
if test -f "$live/$country.idx"; then
  ln "$live/$country.idx" "$stage/previous.idx"
fi
mv -f "$stage/$country.idx" "$live/$country.idx"
```

### Start and test Tachyon

Before enabling it, [check which hosts can receive searches](#choosing-between-photon-and-tachyon). On first install, run the two service commands. For a refresh, skip straight to the checks.

```bash
openmapx services enable tachyon
openmapx services start tachyon
```

```bash
curl -fsS --retry 30 --retry-connrefused --retry-delay 2 --max-time 5 \
  http://127.0.0.1:8789/health
curl -fsS 'http://127.0.0.1:8789/api?q=Andorra&limit=1'
```

Expect `ready: true`, your country in `index.shards` and a matching place in `features`. Use a place inside your coverage. The image has no Docker health check. If readiness fails, check the file permissions and run `openmapx check`. Once ready, [select Photon Geocoding](#pointing-the-app-at-your-geocoder) even if Tachyon is your only engine.

### Refresh or roll back {/* #refreshing-and-sizing */}

OpenMapX does not schedule Tachyon builds. Repeat the [build and installation](#prepare-a-country-index) with a fresh dump. **Never overwrite or truncate the live file in place.** Tachyon keeps it mapped while opening the replacement and checks for changes every 30 seconds.

Repeat the [health check and sample search](#start-and-test-tachyon). In `/health`, check that `reloads` increased, `reloadFailed` stayed unchanged and `index.shards` shows the new data date. Keep the staging directory until all checks pass. A successful search alone can come from the old index.

If the reload fails, restore the previous file **before** restarting. Run these commands only if the staging directory contains `previous.idx`, then repeat the checks.

```bash
mv -f "$stage/previous.idx" "$live/$country.idx"
openmapx services restart tachyon
```

## Nominatim

Generate a separate password with `openssl rand -hex 32`. Set `NOMINATIM_DB_PASSWORD` in `infra/docker/.env` before enabling Nominatim. It must differ from `POSTGRES_PASSWORD`. The image applies the password at initial import. Editing it later does not rotate an existing database's password.

By default `NOMINATIM_UPDATE_MODE=none` keeps the imported snapshot. For continuous updates, set a replication feed matching the extract **before** switching modes. The default feed is worldwide and can introduce changes from outside the region. For Germany, use these settings.

```dotenv
NOMINATIM_REPLICATION_URL=https://download.geofabrik.de/europe/germany-updates/
NOMINATIM_UPDATE_MODE=continuous
```

With [data-manager running](../install/preparing-data.md), download the extract and let the first startup import it. Allow disk space for the database, flat nodes and temporary files. The 64 GiB container limit is a ceiling. Adjust `NOMINATIM_THREADS` for your host.

```bash
openmapx data download osm europe/germany
openmapx services enable nominatim
openmapx services start nominatim
openmapx services logs nominatim --follow
```

The import can outlast the initial health-check grace period. Check for an answer before selecting `geocoding-nominatim`.

```bash
curl -fsS http://127.0.0.1:8088/status
curl -fsS 'http://127.0.0.1:8088/search?q=Berlin&format=jsonv2'
```

Check the displayed address and test reverse lookup. If only reverse lookup works, inspect the service's `REVERSE_ONLY` and `IMPORT_STYLE` settings. Apply replication changes with `openmapx services start nominatim` and check the data timestamp.

## Pelias

Pelias needs Elasticsearch, Placeholder and Point-in-Polygon alongside its API. Check the Docker host's `vm.max_map_count` with `sysctl vm.max_map_count`. Elasticsearch needs at least `262144`. If lower, increase it on the host and persist that setting across reboots.

For a **rebuild**, first stop all four consumers with `openmapx services stop --preset pelias`. The build uses temporary Elasticsearch storage and keeps the previous index on failure. Allow space for both. Restart the services after a failed rebuild to serve the previous index.

```bash
openmapx data download osm europe/germany
openmapx services enable pelias
openmapx services build pelias --region europe/germany
openmapx services start --preset pelias
curl -fsS http://127.0.0.1:9200/_cluster/health
curl -fsS 'http://127.0.0.1:4300/v1/search?text=Berlin&size=1'
```

Check for a green or yellow cluster and a feature with the expected label. If the cluster is red, check disk space, kernel settings and logs. Select `geocoding-pelias`. For an external installation, supply a reachable endpoint. Pelias has no public fallback.

## Entur

In `geocoding-entur`, set `clientName` to your application identity for the `ET-Client-Name` header. The default `boundaryCountry` is `no` for Norway. Use one lowercase two-letter country code or an empty string to remove the country filter. `multiModal` accepts `parent` (default), `child` or `all` for grouped stops.

Keep the endpoint unversioned, for example `https://api.entur.io/geocoder`. Select the integration, search for Oslo Central Station and verify the suggestion and source. If transit stop search differs, check `transit-entur` separately. It has its own `geocoderEndpoint` and filters.
