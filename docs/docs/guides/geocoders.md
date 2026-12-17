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
| [Tachyon](#tachyon)     | Local search for selected countries                 | Download or build a file per country           |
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

[Tachyon](https://github.com/marselnenaj/tachyon/tree/v0.2.6) reads one index file (a shard) per country. Prepare at least one country **before starting Tachyon**. On existing installations, upgrade the service to 0.2.6 before downloading v4 indexes. Run the commands as the deployment user from the instance directory on the Docker host. You can use Tachyon without installing Photon.

Ranking can differ from Photon. Tachyon uses the map zoom and ignores Photon's location bias scale. OpenMapX requests English, German, French or Italian by base language and uses local names for other languages.

### Prepare a country index

Download one or more indexes by two-letter country code. For example, to cover Germany and the Netherlands and include major places worldwide, run:

```bash
openmapx data tachyon download de nl world
openmapx data tachyon status
```

Omit `world` for regional coverage only. It adds towns and prominent landmarks outside your countries, without street or house-number coverage there. This can help searches for distant destinations and can add more places with the same name. The command updates only the indexes you name. Omitting an installed index leaves it in place.

The CLI contacts GitHub Container Registry directly for [Tachyon's prebuilt files](https://github.com/marselnenaj/tachyon/blob/v0.2.6/docs/pipeline.md). GitHub receives the download requests, including which indexes you fetch. Neither GitHub nor GraphHopper receives searches through this download process. The CLI checks each file's size and SHA-256 against the publisher's catalogue, then checks the format, country, data date and sources before installing any downloads. Allow disk space for the active, staged and previous files.

Check the country codes, dates and sources in `status`, then [start and test the service](#start-and-test-tachyon). Status describes files on disk. Use `/health` to see what the running server has loaded.

### Tachyon address registers

Keep the [OpenStreetMap attribution](https://www.openstreetmap.org/copyright) for data from GraphHopper's Photon dumps. Tachyon may merge official addresses into prebuilt country indexes. The following credits apply where the named register appears in `openmapx data tachyon status`. Tachyon converts coordinates and combines the addresses with OpenStreetMap streets. See [Tachyon's source notes](https://github.com/marselnenaj/tachyon/blob/v0.2.6/docs/registers.md).

- Austria — © [Österreichisches Adressregister, BEV](https://www.bev.gv.at/), [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- Belgium — [BeST Address, BOSA and the Regions of Belgium](https://opendata.bosa.be/), Open Data / CC0.
- Switzerland — © [swisstopo, Amtliches Gebäudeadressverzeichnis](https://www.swisstopo.admin.ch/), Open Data.
- Czechia — [RÚIAN, ČÚZK](https://vdp.cuzk.cz/), Open Data.
- France — [Base Adresse Nationale, IGN/Etalab](https://adresse.data.gouv.fr/), [Licence Ouverte 2.0](https://www.etalab.gouv.fr/licence-ouverte-open-licence/).
- Luxembourg — [BD-Adresses, ACT Luxembourg](https://data.public.lu/), CC0.

### Build from a Photon dump

To use only OpenStreetMap data or choose another snapshot, run the commands below in one Bash session with `md5sum` and `jq`. Allow space for the dump, the build and both versions of the index. The server defaults to a 2 GiB memory limit. The build runs separately and can use more. For additional searchable names, add a flag such as `--name-langs nl,es,pl` to the build. This does not change the available display languages.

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
curl -fsS --retry 30 --retry-all-errors --retry-delay 2 --max-time 5 \
  http://127.0.0.1:8789/health
curl -fsS 'http://127.0.0.1:8789/api?q=Berlin&limit=1'
```

Expect `ready: true`, your country in `index.shards` and a matching place in `features`. Use a place inside your coverage. Docker checks readiness with `/tachyon healthcheck`. If readiness fails, check the file permissions and run `openmapx check`. Once ready, [select Photon Geocoding](#pointing-the-app-at-your-geocoder) even if Tachyon is your only engine.

### Refresh or roll back {/* #refreshing-and-sizing */}

Repeat the download command with the codes to refresh, or repeat the [local build](#build-from-a-photon-dump) with a fresh dump. OpenMapX does not schedule refreshes. Use one writer at a time. **Never overwrite or truncate a live file in place.** Each replacement is an atomic rename. A set of countries can change one at a time. Tachyon checks for changes every 30 seconds.

Repeat the [health check and sample search](#start-and-test-tachyon). For changed files, check that `reloads` increased, `reloadFailed` stayed unchanged and `index.shards` shows the expected dates. A successful search alone can come from the old index.

If a reload fails, restore the previous file **before** restarting. Each changed download keeps the last file as `<code>.idx.previous`. A repeat download of identical data leaves it intact. To restore Germany, check for `de.idx.previous` and run:

```bash
openmapx data tachyon status
openmapx data tachyon rollback de
```

Rollback consumes the saved copy. For a manual build, use `mv -f "$stage/previous.idx" "$live/$country.idx"` instead. For a first download with no previous copy, move the unwanted file out of `infra/docker/data/tachyon`. Keep at least one working country file. Repeat the checks. If an interrupted command left `infra/docker/data/tachyon/.update`, confirm no download or rollback is running, move that directory outside the index directory and inspect it before retrying. If it contains a `<code>.idx.previous` without a matching `<code>.idx`, the replacement may have succeeded before the CLI saved the backup. Keep that previous file for recovery.

**Before downgrading** to Tachyon 0.1.29, restore v3 files and move any remaining v4 files outside the index directory. Tachyon 0.2.6 reads existing v3 files. Keep a separate copy of them if you might downgrade after multiple refreshes.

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
