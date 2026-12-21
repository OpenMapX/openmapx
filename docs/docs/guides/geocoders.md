---
title: Configure address search
description: Choose a geocoder, configure search order, prepare local Photon, Tachyon, geors, Nominatim or Pelias and test a known address.
---

# Configure address search

A geocoder turns names and addresses into coordinates and can look up an address for a point. For general address searches, OpenMapX asks only the providers listed in **Provider order**. Without a saved order, the default follows the services applied to the API.

- With local Tachyon or Photon, OpenMapX uses **Photon Geocoding** alone. [Tachyon](#tachyon) is the recommended starting point for worldwide search on a home server.
- With neither, it uses **MapTiler** alone. Removing the last local engine restores this hosted default.

A key saved under **Settings → Map** does not configure search. MapTiler geocoding uses its own credential or the shared `MAPTILER_API_KEY` environment variable.

| Choose                  | When you need                                          | Setup                                          |
| ----------------------- | ------------------------------------------------------ | ---------------------------------------------- |
| MapTiler                | Hosted address search                                  | Obtain a key with geocoding access             |
| [Photon](#photon)       | Local search as you type                               | Download a prebuilt index                      |
| [Tachyon](#tachyon)     | Worldwide or regional address search                   | Download indexes or build from a Photon dump   |
| [geors](#geors)         | Regional addresses and place details without Nominatim | Share an extract with regol-server             |
| [Nominatim](#nominatim) | Local OpenStreetMap lookup and reverse geocoding       | Import an extract into a dedicated database    |
| [Pelias](#pelias)       | Addresses and places with Who's On First boundaries    | Build an index and run four services           |
| [Entur](#entur)         | Norwegian place and transit-stop search                | Identify your application and choose a country |

The search box also asks [suggestion providers](./integration-directory.mdx#search-suggestions) independently. Even when all your geocoders run locally, transit suggestions can send text to Transitous, Entur or a configured DB RIS service. In the directory, select **Search suggestions** under **Function** to identify providers. Disable unwanted integrations before entering private queries.

Hosted lookups can send search text, coordinates, language and map location to the provider through the API. Review [data use](../administration/integrations-administration.md#data-use-policy) and retain the supplier and OpenStreetMap credits.

## Select the provider {/* #pointing-the-app-at-your-geocoder */}

For a local service, follow its setup section below and check its response. For a separate instance, check [endpoint precedence](../administration/integrations-administration.md#the-config-cascade).

1. Open **Admin → Integrations** and find the provider. For MapTiler, enter your [API key](https://cloud.maptiler.com/account/keys/) under **Credentials** in `geocoding-maptiler`. Check your plan's permitted uses, geocoding quota and key restrictions.
2. Enable the provider integration. For a managed local service, leave its endpoint empty. After changing the selection, run `openmapx services start api` from the instance directory. This can briefly interrupt the API.
3. Open **Geocoding → Configuration → Provider order**. Check the current order. To override it, add a provider from **Available** and move it up. A saved order, even an empty one, takes precedence over automatic selection. Remove providers that should never receive fallback queries. For host-managed configuration, set `INTEGRATION_GEOCODING_PROVIDER_ORDER` to a comma-separated list such as `geocoding-photon,geocoding-maptiler` and apply the API environment.
4. Type a known street name inside your coverage and check the credits under the suggestions. Select a result and check its position. Test a point on the map for reverse lookup.

For more detailed OpenStreetMap coverage, add **Nominatim and geors Geocoding** (`geocoding-nominatim`) after Photon Geocoding. Set up [geors](#geors) or [local Nominatim](#nominatim) first. For a hybrid setup, add MapTiler last only if it may receive queries that local engines cannot answer. For Norway, you can select Entur first.

For reverse lookup, managed Nominatim and Pelias use the recorded boundary of the current OSM extract. Test one point inside and one outside. Inside, a successful lookup with no address ends the search. Outside, OpenMapX skips that geocoder. A failure lets the next listed provider try. If no provider can answer, the map gets no address.

Keep the imported database or index aligned with the current extract when switching regions. OpenMapX cannot verify which file a running geocoder imported. Without a known boundary, an empty result can reach the next provider. The same applies to custom endpoints, hosted services and the separate Photon and Tachyon datasets.

Text searches and autocomplete can still reach the next listed geocoder on an empty answer. A location hint only affects ranking. Remove hosted providers that must never receive queries. OpenMapX caches reverse lookups for a day to save hosted quota. Nearby points on opposite sides of a known extract boundary use separate cache entries.

After a timeout, a connection outage or a server error, the [provider circuit breaker](../administration/monitoring.md#transit-provider-health) skips that geocoding integration for five minutes before allowing one retry. This applies across text search, autocomplete and reverse lookup.

If the results come from another provider, check the selected order, the provider's **Health** tab and the local query examples below. During a switch, keep the previous index until you have verified the replacement.

The order governs general geocoding. Separate lookups for OpenStreetMap references, place details and specialist codes can still use other sources. Check whether [geors](#geors) is selected, Geocoding's `nominatimUrl` and [OSM query settings](./osm-data-queries.md) for those requests. The optional `geocoding-motis` can send lookups to [Transitous](./transit-engines.md) when hosted queries are allowed and local MOTIS is unavailable or returns no match.

:::caution[Public geocoders have usage restrictions]

Without a local or configured endpoint, Photon and Nominatim can use public servers. [Komoot's Photon demo](https://github.com/komoot/photon#demo-server) permits only very occasional searches. The [public Nominatim policy](https://operations.osmfoundation.org/policies/nominatim/) prohibits autocomplete, requires application identification and attribution, and caps the entire application at one request per second. Do not select public Nominatim for search as you type.

:::

## Choose between Photon and Tachyon {/* #choosing-between-photon-and-tachyon */}

Both engines use [Photon Geocoding](./integration-directory.mdx#geocoding-photon) (`geocoding-photon`). It appears once in **Provider order** for either engine. If you run both, set **Photon Geocoding → Configuration → Preferred local geocoder** (`primaryEngine`). The choice applies to search, suggestions from this provider and reverse lookups.

| Local services     | First attempt                                   | On error or no match                            |
| ------------------ | ----------------------------------------------- | ----------------------------------------------- |
| Photon and Tachyon | Preferred engine (default Tachyon)              | Other local engine                              |
| Photon only        | Photon                                          | None                                            |
| Tachyon only       | Tachyon                                         | Explicit Photon URL outside `komoot.io`, if set |
| Neither            | Configured Photon URL or Komoot's public Photon | None                                            |

**Photon endpoint URL** takes precedence over the API's `PHOTON_URL`. With Tachyon alone, an explicit alternate can receive search text, map locations and coordinates. To avoid this, clear both settings, including any [environment override](../administration/integrations-administration.md#the-config-cascade). OpenMapX never adds public Photon as an alternate. Later providers in **Provider order** can still receive the request.

The table uses the selection applied to the API. If the API cannot verify the host’s selection files at startup, it temporarily uses the selection from when its container was created. With neither engine in that selection the automatic order uses MapTiler. If you explicitly listed Photon Geocoding and have no configured URL, searches can reach public Photon. Verify the applied selection before sending private queries.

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

Look for Berlin in `features` and [select](#pointing-the-app-at-your-geocoder) `geocoding-photon`. The default 720-hour refresh interval and parallel update strategy require space for both old and new indexes. Check disk space and the index region if startup stalls.

For worldwide coverage, keep `PHOTON_REGION=planet`. [Photon recommends](https://github.com/komoot/photon#installation) SSD storage and at least 64 GB of RAM for smooth operation. Its active index uses about 95 GB and grows over time. Raise the default 8 GiB [container memory limit](../install/managing-services.md) under **Admin → Services → Photon → Configuration** or with `SERVICE_PHOTON_OPENMAPX_MEMORY_MIB` in `infra/docker/.env`. Leave memory for the host and other services. Apply changes before starting the download.

## Tachyon

[Tachyon](https://github.com/marselnenaj/tachyon/tree/v0.2.10) reads one index file (a shard) per country. Prepare at least one country **before starting Tachyon**. If you still run Tachyon 0.1.29, upgrade the service before downloading v4 indexes. Run the commands as the deployment user from the instance directory on the Docker host. You can use Tachyon without installing Photon.

Ranking can differ from Photon. Tachyon uses the map zoom and ignores Photon's location bias scale. OpenMapX requests English, German, French or Italian by base language and uses local names for other languages.

### Download Tachyon indexes {/* #prepare-a-country-index */}

On an empty installation the default download includes every available country and the global places index. Allow about **11 GB** for the initial transfer and **40 GB of SSD space** for the live files, a rollback copy and a staged refresh. The service has a 2 GiB memory limit and reads indexes from disk as needed.

Preview the transfer size first. The preview fetches the catalogue and checks existing files without downloading indexes. Before a download or refresh, the CLI requires enough free space on the index filesystem for the changed files plus a 5 GiB reserve. Existing files stay in place until the entire download passes verification.

```bash
openmapx data tachyon download --dry-run
openmapx data tachyon download
openmapx data tachyon status
```

For a smaller installation, pass two-letter country codes on the first download. For example, `openmapx data tachyon download de nl world` covers Germany and the Netherlands. The optional `world` index adds towns and prominent landmarks elsewhere, without street or house-number coverage there. It can also add more places with the same name.

If you already have indexes, `download` refreshes only the installed files. Use `openmapx data tachyon download planet` to expand to the full catalogue, including any newly published countries. Naming specific codes updates only those files. No download removes other indexes.

The CLI contacts GitHub Container Registry directly for [Tachyon's prebuilt files](https://github.com/marselnenaj/tachyon/blob/v0.2.10/docs/pipeline.md). GitHub receives the download requests, including which indexes you fetch. Neither GitHub nor GraphHopper receives searches through this download process. The CLI checks each file's size and SHA-256 against the publisher's catalogue, then checks the format, country, data date and sources before installing any downloads.

Check the country codes, dates and sources in `status`, then [start and test the service](#start-and-test-tachyon). Status describes files on disk. Run `openmapx check` to see the loaded indexes, their data dates and reload counts since startup. For large sets, the summary shows a count. Use `/health` for the full list. A reload failure since startup produces a warning. The check fails if it cannot verify coverage or if the loaded countries or dates differ from disk. Wait for the next 30-second scan and compare the files with `/health`. The failure count can include earlier attempts even after a successful reload.

### Tachyon address registers

Keep the [OpenStreetMap attribution](https://www.openstreetmap.org/copyright) for data from GraphHopper's Photon dumps. Tachyon may merge official addresses into prebuilt country indexes. The following credits apply where the named register appears in `openmapx data tachyon status`. Tachyon converts coordinates and combines the addresses with OpenStreetMap streets. See [Tachyon's source notes](https://github.com/marselnenaj/tachyon/blob/v0.2.10/docs/registers.md).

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

Expect `ready: true`, your country in `index.shards` and a matching place in `features`. Use a place inside your coverage. Docker checks readiness with `/tachyon healthcheck`. If readiness fails, check the file permissions and run `openmapx check`. Once ready, [apply the selection to the API and check the provider order](#pointing-the-app-at-your-geocoder).

Even after `ready: true`, the first searches can exceed OpenMapX's four-second request timeout while Tachyon reads from disk. Try a few addresses in the areas you use and repeat the searches. If they keep timing out, check storage performance and memory pressure or use a smaller regional set. [Fallback rules](#choosing-between-photon-and-tachyon) apply to timeouts.

### Refresh or roll back {/* #refreshing-and-sizing */}

For **automatic updates**, set up one daily host timer for `openmapx data tachyon refresh`. The command checks the publisher's v4 catalogue against the SHA-256 files saved by `download`. It can download changed indexes, including corrections for the same date. It skips older dates, local builds, rolled-back files and empty installations. It leaves the running server version unchanged.

- The default download on an empty installation and `download planet` also enroll newly published countries. Removing an index pauses expansion until the worldwide set is complete again.
- Choosing country codes on the first download keeps the installation regional, even with `world`. Naming a country later updates just that file and leaves the existing coverage choice unchanged. For older installations, run `openmapx data tachyon download planet` once to follow the full catalogue, or name just the files to manage, for example `openmapx data tachyon download de nl`. The manual command can replace custom builds.

On Linux with systemd, download [openmapx-tachyon.service](pathname:///systemd/openmapx-tachyon.service) and [openmapx-tachyon.timer](pathname:///systemd/openmapx-tachyon.timer). Review both files. In the service file, adjust `User`, `WorkingDirectory` and the executable path in `ExecStart` to match the deployment account with Docker access, the instance directory and the installed launcher. Run these commands from the directory containing the reviewed files. A missed run can start immediately.

```sh
sudo install -m 0644 openmapx-tachyon.service openmapx-tachyon.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now openmapx-tachyon.timer
systemctl list-timers openmapx-tachyon.timer
sudo journalctl -u openmapx-tachyon.service
```

If you use cron instead, add this line to the deployment account's crontab, adjusting both paths. Make sure cron can find Docker.

```cron
17 3 * * * cd /home/openmapx/openmapx && /usr/local/bin/openmapx data tachyon refresh
```

Check the first run and monitor failures. If host maintenance defers a refresh, run it again after maintenance or wait for the next daily check. Set `TACHYON_AUTO_REFRESH=false` in `infra/docker/.env` to pause the job. The next check reads that file directly.

For **manual updates**, use `download` for prebuilt files or repeat the [local build](#build-from-a-photon-dump) with a fresh dump. Use one writer at a time. **Never overwrite or truncate a live file in place.** Each replacement is an atomic rename. A set of countries can change one at a time. Tachyon checks for changes every 30 seconds.

Repeat the [health check and sample search](#start-and-test-tachyon). For changed files, check that `reloads` increased, `reloadFailed` stayed unchanged and `index.shards` shows the expected dates. A successful search alone can come from the old index.

If a reload fails, restore the previous file **before** restarting. Each changed download keeps the last file as `<code>.idx.previous`. A repeat download of identical data leaves it intact. To restore Germany, check for `de.idx.previous` and run:

```bash
openmapx data tachyon status
openmapx data tachyon rollback de
```

Rollback consumes the saved copy and pauses automatic updates for that file until you run `download` for it again. For a manual build, use `mv -f "$stage/previous.idx" "$live/$country.idx"` instead. For a first download with no previous copy, move the unwanted file out of `infra/docker/data/tachyon`. Keep at least one working country file. Repeat the checks. If an interrupted command left `infra/docker/data/tachyon/.update`, confirm no download or rollback is running, move that directory outside the index directory and inspect it before retrying. If it contains a `<code>.idx.previous` without a matching `<code>.idx`, the replacement may have succeeded before the CLI saved the backup. Keep that previous file for recovery.

**Before downgrading** to Tachyon 0.1.29, restore v3 files and move any remaining v4 files outside the index directory. The current version reads existing v3 files. Keep a separate copy of them if you might downgrade after multiple refreshes.

## geors

Choose [geors](https://github.com/Fanna1119/geors) to look up places and addresses in a local OpenStreetMap extract without running Nominatim. It reads the same extract and database as [regol-server](./osm-data-queries.md#enabling-regol-server). Use a Linux amd64 host with a local filesystem. Leave room for the Rust build cache and both the current and replacement indexes. Before importing, geors checks for free space in `infra/docker/data/geors/state` equal to four times the PBF size plus 1 GiB. This estimate covers the new address index and temporary files. Actual usage varies. The service checks space again as it sorts and writes the OSM lookup tables. The default container limit is 6 GiB. Large imports can require more. Set `SERVICE_GEORS_OPENMAPX_MEMORY_MIB` in `infra/docker/.env` to change it.

1. [Prepare the extract and start regol-server](./osm-data-queries.md#enabling-regol-server). Confirm it serves the expected data. If a single-country extract lacks complete country boundaries, set `SERVICE_GEORS_GEORS_DEFAULT_COUNTRY` to the two-letter country code, for example `DE` for Berlin. This helps import addresses. It cannot supply missing country polygons.
2. Run the following in the instance directory. The first start downloads locked Rust dependencies from GitHub and crates.io and compiles the service. Changes to the embedded source or compiler can require another build. Leave the service on its private network.

   ```bash
   openmapx services enable geors
   openmapx services start geors
   openmapx services logs geors --tail 100
   openmapx check
   ```

3. Look for `Serving geors with` after a build or `Reopened geors with` after a restart. Check that `openmapx check` reports fresh data. Compare the `.gol` filename with `regol: gol` at `http://127.0.0.1:8084/api/status`. Run `openmapx services start api` to apply the selection. Check **Admin → System → Deployment**. Until the API uses the new selection, its previous endpoints can still receive requests.
4. Open a known place inside the extract. Check its address and contact information. To include geors in general search, enable **Nominatim and geors Geocoding** and [add it to the provider order](#pointing-the-app-at-your-geocoder). Use it alone to test a local address and a point outside the extract.

### Coverage and privacy

Selecting geors takes precedence over local, configured and public Nominatim for the geocoder, place details, country and shared mobility city lookups. A missing result or failed request never retries on Nominatim. When the API cannot verify the applied service selection, these lookups can be unavailable until it recovers. General searches still follow the provider order. A miss can go to the next listed provider, including a hosted service. Other OSM queries follow [their own public access setting](./osm-data-queries.md). Review photo, knowledge and other integrations separately.

Worldwide Tachyon can find places outside the local extract. Details there may be missing. Inside the extract, a town search can return a label node without the boundary highlight of a relation. OpenMapX omits incomplete shapes. Country and city lookups use containment in simplified polygons, so points very close to a border can be ambiguous.

### Refresh or switch back

[Refresh the regol extract](./osm-data-queries.md#enabling-regol-server) with a replacement file and run `openmapx data link`. Never overwrite a linked file in place. Every 30 seconds, geors checks whether regol has published a database matching the linked extract. It keeps serving the previous pair while preparing a replacement. After a failure, a retry for the same input waits one minute. The wait doubles up to 15 minutes. A new matching input can start on the next check.

If `openmapx check` reports stale data, check both services' logs, file permissions and free space. Restore a valid extract and relink it if necessary. After a restart, `Reopened geors with` means the saved indexes and their original regol database are still available. They can serve stale results until the refresh succeeds. If the database is gone, the indexes are incomplete or the engine or country setting has changed, geors remains unavailable until it can build a matching pair.

Before switching back, check the Nominatim endpoint and provider order. The public default may receive coordinates and searches again. Stop geors while it is still selected, then run `openmapx services disable geors` and `openmapx services start api`. Keep regol-server explicitly selected if you use it independently.

## Nominatim

Generate a separate password with `openssl rand -hex 32`. Set `NOMINATIM_DB_PASSWORD` in `infra/docker/.env` before enabling Nominatim. It must differ from `POSTGRES_PASSWORD`. The image applies the password at initial import. Editing it later does not rotate an existing database's password.

By default `NOMINATIM_UPDATE_MODE=none` keeps the imported snapshot. For continuous updates, set a replication feed matching the extract **before** switching modes. The default feed is worldwide and can introduce changes from outside the region. For Germany, use these settings.

```dotenv
NOMINATIM_REPLICATION_URL=https://download.geofabrik.de/europe/germany-updates/
NOMINATIM_UPDATE_MODE=continuous
```

With [data-manager running](../install/preparing-data.md), download the extract and let the first startup import it. Allow disk space for the database, flat nodes and temporary files. For a planet import, [Nominatim recommends](https://nominatim.org/release-docs/latest/admin/Installation/) at least 128 GB of RAM. Raise the 64 GiB container limit in **Admin → Services → Nominatim → Configuration** or set `SERVICE_NOMINATIM_OPENMAPX_MEMORY_MIB` before importing. Adjust `NOMINATIM_THREADS` for your host.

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
