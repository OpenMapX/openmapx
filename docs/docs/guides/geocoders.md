---
title: Configure address search
description: Choose a geocoder, configure search order, prepare local Photon, Tachyon, geors, Nominatim or Pelias and test a known address.
---

# Configure address search

A geocoder turns an address into a point on the map. Reverse lookup finds an address for a point. If you installed Tachyon during [guided setup](../install/getting-started.md), [check the running index](#start-and-test-tachyon) before downloading anything.

| Choose                                      | What you need                                                               |
| ------------------------------------------- | --------------------------------------------------------------------------- |
| [Tachyon](#tachyon)                         | One or more country indexes, optionally towns worldwide                     |
| [Photon](#photon)                           | A prebuilt regional or planet index and space for parallel updates          |
| [geors](#geors)                             | A regional extract shared with regol-server for addresses and place details |
| [Nominatim](#nominatim)                     | A dedicated database and an OpenStreetMap import                            |
| [Pelias](#pelias)                           | Four services and a local build with Who's On First boundaries              |
| [Hosted Photon or MapTiler](#hosted-search) | A paid overpass.ch account or written MapTiler agreement                    |
| [Entur](#entur)                             | Addresses in Norway only, with a name that identifies your installation     |

**Before entering private queries**, open the [integration directory](./integration-directory.mdx) and choose **Function → Search suggestions**. Even with a local geocoder, [hosted Transitous](./transit-engines.md#hosted-transit) can receive text as you type. Disable unwanted integrations. Keep supplier and OpenStreetMap credits visible.

## Select and test a provider {/* #pointing-the-app-at-your-geocoder */}

Run host commands from the instance directory as its owner.

1. Prepare and test your chosen service below. After changing the local selection, run `openmapx services start api`. This can briefly interrupt the API.
2. Open **Admin → Integrations** and enable the provider. Leave the endpoint empty for a managed service.
3. Check **Geocoding → Configuration → Provider order**. With local Photon or Tachyon, **Photon Geocoding** may already be first. If your provider is missing, choose **Add** under **Available**. Move it to the top if needed. Each change saves automatically.
4. Type a known street in the search box. Check the credits under the suggestions, select a result and verify its position. Test reverse lookup inside and outside the region.

Only listed geocoders participate. With no saved order, OpenMapX selects Photon Geocoding alone if the API has local Photon or Tachyon. Otherwise the list starts empty. Removing the last provider disables general address search.

If the primary is missing, check its settings and the services applied to the API. HTTP 503 with `GEOCODING_UNAVAILABLE` means search is unavailable. A working provider can still return no matches.

<details>
<summary>Use a separate server or a chain of local engines</summary>

For your own Photon, Pelias or Nominatim server, [set the endpoint](../install/configuration.md#backend-endpoint-overrides). Repeat the exact base URL, including any path, in **Operator-controlled endpoint**, even for an environment override. Use **Endpoint authorization** for the complete Authorization header. Keep credentials out of URLs.

A remote primary receives the request alone. Only managed engines can follow a local primary. For example, to try Tachyon and then geors, select **Photon Geocoding** followed by **Nominatim and geors Geocoding**. The equivalent host override is `INTEGRATION_GEOCODING_PROVIDER_ORDER=geocoding-photon,geocoding-nominatim`. [Apply the API environment](../install/configuration.md#deployment-settings).

Search and reverse lookup can try the next local engine after a miss or temporary failure. A miss from one engine while another is unavailable does not rule out a match. Nominatim and Pelias can serve older regions than the latest download. Keep the previous index until you verify its replacement.

</details>

<details>
<summary>Address search works but place details are missing</summary>

OpenStreetMap references, place details and country lookups use [geors](#geors), local Nominatim or the separately confirmed **Nominatim lookup URL** in Geocoding. Check [OSM queries](./osm-data-queries.md) for place matching. When selected, `geocoding-motis` uses local MOTIS unless you select and approve [Transitous](./transit-engines.md#hosted-transit) as primary.

</details>

## Hosted search

A map key alone cannot enable hosted search. The public Nominatim and Komoot demo servers are unavailable. Keep **Local queries only** on if queries must stay local.

1. Check that the agreement covers forwarding queries from your server, public API clients and processing personal data. Choose a provider below. Save secrets under **Credentials**.
2. After saving the configuration, [review the account](../administration/integrations-administration.md#data-use-policy) in **Admin → Settings → Data use → Approved source IDs**. Approve `overpass-ch-geocoding` for Photon, `maptiler` for MapTiler or `entur-geocoder` for Entur.
3. [Select the provider first](#pointing-the-app-at-your-geocoder). Search for a public landmark and check the provider's usage dashboard. If it fails, check approval, credentials and quota.

### Photon through overpass.ch

Choosing `hosted` for search during [setup](../install/configuration.md#initial-provider-choices) sets the provider order to Photon Geocoding alone and **Hosted Photon search** to `primary`. [Change these host overrides](../install/configuration.md#per-integration-and-per-service-overrides) before switching to local search or adding another provider.

In **Photon Geocoding**, set **overpass.ch geocoding plan** to `paid-approved` with a [qualifying plan](https://overpass.ch/geocoding), enter a dedicated **overpass.ch geocoding key** and choose **Hosted Photon search**.

| Mode            | When a query goes to overpass.ch                                                                         |
| --------------- | -------------------------------------------------------------------------------------------------------- |
| `off` (default) | Never                                                                                                    |
| `primary`       | Directly, even with a local index                                                                        |
| `manual`        | Only when someone selects **Search online once with overpass.ch** after typing at least three characters |
| `outage`        | Manually or after every verified local Photon and Tachyon engine fails                                   |

For `manual` and `outage`, keep local Photon or Tachyon running. A one-time search sends text and language. Editing the text returns to local results. API clients can request it with `online=overpass.ch` on the Geocoding integration's `GET /geocode` route.

Automatic backup requires **Photon Geocoding** alone in the order. Every local engine must have recent readiness evidence and return HTTP 502, 503 or 504 without a retry delay. A timeout, refusal, cancellation, missing service, incomplete import or empty result cannot trigger it. A map centre affects ranking, never permission to send a search online.

Hosted requests can include text, language and map location. Enable **Hosted reverse geocoding** separately to send precise coordinates. The provider can log metadata including query hashes. Autocomplete starts at three characters and costs one request per query. All API replicas share 300 attempts per minute and 100,000 per 31 days, at least 200 ms apart. Routing and OSM lookups need separate approvals.

### MapTiler

In **MapTiler Geocoding**, confirm **MapTiler geocoding agreement** only if a written agreement covers server requests and forwarding results to your application. Review [terms](https://www.maptiler.com/terms/cloud/) and quota. Supply a [geocoding key](https://cloud.maptiler.com/account/keys/) or use `MAPTILER_API_KEY`. The provider receives text or coordinates, language and result limits. The optional `MAPTILER_DAILY_REQUEST_LIMIT` covers requests using the shared key, including satellite tiles.

OpenMapX skips shared geocoding result caches for remote primary providers, one-time online searches and searches eligible for outage backup.

### Entur for Norway {/* #entur */}

Entur serves addresses, places and public transport stops in Norway without an account or fee. It receives the text people type, or the point they look up, and the language.

1. In **Entur Geocoding**, set **ET-Client-Name** to a name for your organization and installation, such as `example-maps`. Entur [requires every application to identify itself](https://developer.entur.no/terms-of-service) and counts its limits per name.
2. Under **Data use**, approve `entur-geocoder`. This covers the suppliers whose records it returns: the National Stop Register, OpenStreetMap and Kartverket. Their credits appear with the results.
3. [Select the provider first](#pointing-the-app-at-your-geocoder) and search for `Karl Johans gate 1`.

Results cover Norway. Leave **Boundary country** at `no` unless you need another area. **Entur Transit** searches for stops with its own **ET-Client-Name**.

## Choose between Photon and Tachyon {/* #choosing-between-photon-and-tachyon */}

Both use one [Photon Geocoding](./integration-directory.mdx#geocoding-photon) entry. Set **Hosted Photon search** to `off` for local use. A single managed engine handles search, suggestions and reverse lookup. With both, **Preferred local geocoder** defaults to Tachyon. The other engine gets a turn on a miss or server error within the same four-second deadline.

Test [Photon](#photon) and [Tachyon](#start-and-test-tachyon) separately if you run both. Before removing either, check the saved order and clear unused approvals. With neither installed and hosting off, a confirmed **Photon endpoint URL** takes precedence over `PHOTON_URL`. The `manual` and `outage` modes require a managed engine.

## Photon

Choose a [prebuilt region](https://github.com/rtuszik/photon-docker#available-regions) in `infra/docker/.env` **before the first start**. Photon defaults to `planet` regardless of `OPENMAPX_REGION`. The parallel update every 720 hours needs space for both old and new indexes.

For `planet`, [Photon recommends](https://github.com/komoot/photon#installation) SSD storage and at least 64 GB of RAM. The active index alone uses about 95 GB and grows. Raise the default 8 GiB [memory limit](../install/managing-services.md#operator-settings-and-resource-limits) with `SERVICE_PHOTON_OPENMAPX_MEMORY_MIB` before startup. Leave room for the host and other services.

For Germany, set this region.

```dotenv
PHOTON_REGION=germany
```

Watch the download and extraction, then leave the logs with Ctrl+C.

```bash
openmapx services enable photon
openmapx services start photon
openmapx services logs photon --follow
```

```bash
curl -fsS 'http://127.0.0.1:2322/api?q=Berlin'
```

Look for Berlin in `features`, then [select Photon Geocoding](#pointing-the-app-at-your-geocoder). If startup stalls, check disk space and the region.

## Tachyon

[Tachyon](https://github.com/marselnenaj/tachyon/tree/v0.2.10) reads a file per country, with a default 2 GiB memory limit. It runs without Photon. Prepare an index **before starting the service**. Upgrade Tachyon 0.1.29 before downloading v4 files.

### Download Tachyon indexes {/* #prepare-a-country-index */}

Start with one two-letter country code and optional `world` for towns and landmarks worldwide. Only country indexes supply street addresses. Replace `ad` (Andorra) below with your country.

**Always name the indexes on first use.** A bare `download` on an empty installation selects the entire catalogue. Preview the size and leave at least 5 GiB free beyond the changed files. GitHub Container Registry receives the host IP and download requests, including the indexes you fetch. It receives no searches through this download.

```bash
openmapx data tachyon download ad world --dry-run
```

If the estimate fits, download and check the codes, dates and sources. You can cancel the transfer with Ctrl+C. Keep the [required credits and index offer](#tachyon-address-registers) available.

```bash
openmapx data tachyon download ad world
openmapx data tachyon status
```

**Unrecognized Tachyon sources** means the CLI rejected the whole batch. A preview checks sizes, not sources. Install `world` separately, then [build the affected country from a Photon dump](#build-from-a-photon-dump). For example, if the German index includes an unsupported source, use `country=de` and the [German dump](https://download1.graphhopper.com/public/europe/germany/).

<details>
<summary>Add countries or download the whole catalogue</summary>

Name more country codes in one command or use separate batches to isolate failures. A manual download can replace a local build. With installed indexes, a bare `download` refreshes those files. Use `download planet` to include every published country. Allow about 11 GB of transfer and 40 GB of SSD space for live files, rollback and a staged refresh. Check with `--dry-run`.

Before installing any downloads, the CLI checks their sizes and SHA-256 digests against [Tachyon’s catalogue](https://github.com/marselnenaj/tachyon/blob/v0.2.10/docs/pipeline.md), then checks format, country, data date and sources.

</details>

### Start and test Tachyon

Check `openmapx services status`. Skip the next two commands only if Tachyon is running. If you pressed Enter or chose `later` at the search prompt during guided setup, [download an index](#prepare-a-country-index) first.

```bash
openmapx services enable tachyon
openmapx services start tachyon
```

Compare the loaded indexes with the files on disk. Substitute a place in your coverage.

```bash
openmapx check
curl -fsS --retry 30 --retry-all-errors --retry-delay 2 --max-time 5 \
  http://127.0.0.1:8789/health
curl -fsS 'http://127.0.0.1:8789/api?q=Andorra&limit=1'
```

Expect `ready: true`, your country in `index.shards` and a match in `features`. [Apply the selection and test Photon Geocoding](#pointing-the-app-at-your-geocoder). The search box shows address coverage and whether worldwide towns are loaded. Unknown coverage means the API cannot verify the index.

<details>
<summary>The service is slow or the results differ from Photon</summary>

Early searches can exceed the four-second deadline while Tachyon reads from disk. Try a few addresses twice. If timeouts persist, check storage speed and memory pressure or use a smaller regional set. If readiness fails, check file permissions.

Tachyon uses map zoom and ignores Photon's bias scale. OpenMapX requests English, German, French or Italian by base language and uses local names for other languages.

</details>

For existing indexes, see [automatic refresh, rollback and interrupted downloads](#refreshing-and-sizing).

### Tachyon address registers

Keep the [OpenStreetMap attribution](https://www.openstreetmap.org/copyright) for data from GraphHopper's Photon dumps. Tachyon may merge official addresses into prebuilt country indexes. The following credits apply where the named register appears in `openmapx data tachyon status`. Tachyon converts coordinates and combines the addresses with OpenStreetMap streets. See [Tachyon's source notes](https://github.com/marselnenaj/tachyon/blob/v0.2.10/docs/registers.md).

- Austria: © [Österreichisches Adressregister, BEV](https://www.bev.gv.at/), [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- Belgium: [BeST Address, BOSA and the Regions of Belgium](https://opendata.bosa.be/), Open Data / CC0.
- Switzerland: © [swisstopo, Amtliches Gebäudeadressverzeichnis](https://www.swisstopo.admin.ch/), Open Data.
- Czechia: [RÚIAN, ČÚZK](https://vdp.cuzk.cz/), Open Data.
- France: [Base Adresse Nationale, IGN/Etalab](https://adresse.data.gouv.fr/), [Licence Ouverte 2.0](https://www.etalab.gouv.fr/licence-ouverte-open-licence/).
- Luxembourg: [BD-Adresses, ACT Luxembourg](https://data.public.lu/), CC0.

#### Share a combined index {/* #tachyon-index-licence */}

An index that combines these addresses with OpenStreetMap is a database derived from OpenStreetMap. It falls under the [Open Database License](https://opendatacommons.org/licenses/odbl/1-0/) (ODbL). If your instance is open to the public, you have to offer its visitors that index free of charge. OpenStreetMap's [geocoding guideline](https://osmfoundation.org/wiki/Licence/Community_Guidelines/Geocoding_-_Guideline) explains why. Your code, your users' data and single search results are not affected.

OpenMapX names the license and links to [Tachyon's downloads](https://github.com/marselnenaj/tachyon/pkgs/container/tachyon%2Fshards) in the source details of the search credits. Keep that credit visible. The publisher removes older indexes when it publishes new ones. If someone asks for the version you run, give them the country's `.idx` file from `infra/docker/data/tachyon/`.

You have nothing to offer for a private instance or for an index whose only source in `openmapx data tachyon status` is OpenStreetMap.

### Build from a Photon dump

Use a local build for an OpenStreetMap-only index or a specific snapshot. Repeat it to refresh the file. A manual download naming the same country can replace your build.

<details>
<summary>Build and install an index with Docker</summary>

Run the commands below in one Bash session with `md5sum` and `jq`. Allow space for the dump, the build and both versions of the index. The server defaults to a 2 GiB memory limit. The build runs separately and can use more. For additional searchable names, add a flag such as `--name-langs nl,es,pl` to the build. This does not change the available display languages.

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

[Check the loaded index](#start-and-test-tachyon). Keep `$stage/previous.idx` until you have verified its replacement.

</details>

### Refresh or roll back {/* #refreshing-and-sizing */}

Use one writer at a time. **Never overwrite or truncate a live index.** Each replacement uses an atomic rename. Countries can change one at a time. For a manual update, repeat the [download](#prepare-a-country-index) or [local build](#build-from-a-photon-dump).

`openmapx data tachyon refresh` checks previously downloaded files against the publisher's v4 catalogue, including corrections for the same date. It skips older dates, local builds, rolled-back files and empty installations. It leaves the server version unchanged.

<details>
<summary>Schedule daily refreshes with systemd or cron</summary>

An initial worldwide download or `download planet` also enrolls new countries. Removing an index pauses expansion until the set is complete again. A regional installation stays regional even with `world`. For older installations, run `openmapx data tachyon download ad world` with the files to manage or use `planet` for all.

On Linux, download and review [openmapx-tachyon.service](pathname:///systemd/openmapx-tachyon.service) and [openmapx-tachyon.timer](pathname:///systemd/openmapx-tachyon.timer). Set `User` to the deployment account with Docker access, `WorkingDirectory` to the instance directory and `ExecStart` to use the installed launcher. From the directory containing the reviewed files, install one timer. A missed run can start immediately.

```sh
sudo install -m 0644 openmapx-tachyon.service openmapx-tachyon.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now openmapx-tachyon.timer
systemctl list-timers openmapx-tachyon.timer
sudo journalctl -u openmapx-tachyon.service
```

For cron instead, adjust both paths in the deployment account's crontab and check that cron can find Docker.

```cron
17 3 * * * cd /home/openmapx/openmapx && /usr/local/bin/openmapx data tachyon refresh
```

Monitor the first run and later failures. Host maintenance can defer a refresh until the next run. An expired operation still holding Tachyon blocks refreshes until you [resolve it](../install/upgrading.md#operations-whose-outcome-is-unknown). To pause, set `TACHYON_AUTO_REFRESH=false` in `infra/docker/.env`. The next check reads it directly.

</details>

After the next 30-second scan, repeat the [health and search checks](#start-and-test-tachyon). A search can still use the old index. Check that `reloads` increased, `reloadFailed` stayed unchanged and `index.shards` matches the countries and dates on disk. `openmapx check` warns about reload failures since startup, even after a later success. Unverified or mismatched coverage fails the check.

**If loading fails, restore the previous file before restarting.** A changed download saves the old index as `<code>.idx.previous`. A repeat download of identical data keeps that copy. For Andorra, check for `ad.idx.previous` first.

```bash
openmapx data tachyon status
openmapx data tachyon rollback ad
```

Rollback consumes the saved copy and suspends automatic updates for that country until you download it again. For a manual build use `mv -f "$stage/previous.idx" "$live/$country.idx"` in the build session. With no previous copy, move the unwanted file outside `infra/docker/data/tachyon`. Keep at least one working country file. Repeat the checks.

<details>
<summary>Recover an interrupted download or rollback</summary>

1. Check `openmapx control status`. Confirm the writer stopped before [resolving a held operation](../install/upgrading.md#operations-whose-outcome-is-unknown).
2. Check `openmapx data tachyon status`. A new download can overwrite a local build. For an interrupted rollback, name only countries that still have an `.idx.previous` file.
3. Retry the command. If a checked update was waiting, the next change completes it first, skipping damaged files and any index changed or removed since the interruption. Repeat the download for damaged files. A rollback stops after completing a waiting update because the previous copy changed. Check `status` before retrying.
4. The CLI discards incomplete downloads. If it refuses unexpected contents in `infra/docker/data/tachyon/.update`, move that directory outside the index directory and retry.

</details>

Before downgrading to Tachyon 0.1.29, restore v3 files and move v4 files outside the index directory. The current service reads v3. Keep separate copies if you might downgrade after multiple refreshes.

## geors

[geors](https://github.com/Fanna1119/geors) looks up places and addresses in the same local extract and database as [regol-server](./osm-data-queries.md#enabling-regol-server). Use Linux amd64 and a local filesystem.

Keep enough space for the current index and its replacement. Before import, geors requires four times the PBF size plus 1 GiB free in `infra/docker/data/geors/state`. It checks again while building the lookup tables. Large imports can also exceed the default 6 GiB memory limit. Adjust `SERVICE_GEORS_OPENMAPX_MEMORY_MIB` in `infra/docker/.env` as needed.

1. [Prepare the extract and start regol-server](./osm-data-queries.md#enabling-regol-server). Confirm it serves the expected data. If a single-country extract lacks complete country boundaries, set `SERVICE_GEORS_GEORS_DEFAULT_COUNTRY` to the two-letter country code, for example `DE` for Berlin. This helps import addresses. It cannot supply missing country polygons.
2. Run the following in the instance directory. The service image contains the geocoder. The first start builds the regional index from local data. Leave the service on its private network.

   ```bash
   openmapx services enable geors
   openmapx services start geors
   openmapx services logs geors --tail 100
   openmapx check
   ```

3. Look for `Serving geors with` after a build or `Reopened geors with` after a restart. Check that `openmapx check` reports fresh data. Compare the `.gol` filename with `regol: gol` at `http://127.0.0.1:8084/api/status`. Run `openmapx services start api` to apply the selection. Check **Admin → System → Deployment**. Until the API uses the new selection, its previous endpoints can still receive requests.
4. Open a known place inside the extract. Check its address and contact information. To include geors in general search, enable **Nominatim and geors Geocoding** and [add it to the provider order](#pointing-the-app-at-your-geocoder). Use it alone to test a local address and a point outside the extract.

### Coverage and privacy

Selecting geors takes precedence over local and operator-controlled Nominatim for the geocoder, place details, country and shared mobility city lookups. A missing result or failed request never retries on Nominatim. When the API cannot verify the applied service selection, these lookups can be unavailable until it recovers. General searches still follow the provider order. Other OSM queries follow [their own engine settings](./osm-data-queries.md). Review photo, knowledge and other integrations separately.

Worldwide Tachyon can find places outside the local extract. Details there may be missing. Inside the extract, a town search can return a label node without the boundary highlight of a relation. OpenMapX omits incomplete shapes. Country and city lookups use containment in simplified polygons, so points very close to a border can be ambiguous.

### Refresh or switch back

[Refresh the regol extract](./osm-data-queries.md#enabling-regol-server) with a replacement file and run `openmapx data link`. Never overwrite a linked file in place. Every 30 seconds, geors checks whether regol has published a database matching the linked extract. It keeps serving the previous pair while preparing a replacement. After a failure, a retry for the same input waits one minute. The wait doubles up to 15 minutes. A new matching input can start on the next check.

If `openmapx check` reports stale data, check both services' logs, file permissions and free space. Restore a valid extract and relink it if necessary.

After a restart, `Reopened geors with` means the saved indexes and their original regol database are still available. They can serve stale results until the refresh succeeds. If the database is gone, the indexes are incomplete or the engine or country setting has changed, geors remains unavailable until it can build a matching pair.

Before switching back, check the Nominatim endpoint and provider order. A previously confirmed operator endpoint may receive coordinates and searches again. Stop geors while it is still selected, then run `openmapx services disable geors` and `openmapx services start api`. Keep regol-server explicitly selected if you use it independently.

## Nominatim

Generate a separate password with `openssl rand -hex 32`. Set `NOMINATIM_DB_PASSWORD` in `infra/docker/.env` before enabling Nominatim. It must differ from `POSTGRES_PASSWORD`. The image applies the password at initial import. Editing it later does not rotate an existing database's password.

By default `NOMINATIM_UPDATE_MODE=none` keeps the imported snapshot. For continuous updates, set a replication feed matching the extract **before** switching modes. The default feed is worldwide and can introduce changes from outside the region. For Germany, use these settings.

```dotenv
NOMINATIM_REPLICATION_URL=https://download.geofabrik.de/europe/germany-updates/
NOMINATIM_UPDATE_MODE=continuous
```

With [Data Manager running](../install/preparing-data.md), keep only one extract in `infra/docker/data/osm/`. The first startup imports it. Allow disk space for the database, flat nodes and temporary files. For a planet import, [Nominatim recommends](https://nominatim.org/release-docs/latest/admin/Installation/) at least 128 GB of RAM. Raise the 64 GiB container limit with `SERVICE_NOMINATIM_OPENMAPX_MEMORY_MIB` in `infra/docker/.env` before importing. Adjust `NOMINATIM_THREADS` for your host.

```bash
openmapx data download osm europe/germany
openmapx services enable nominatim
openmapx services start nominatim
openmapx services logs nominatim --follow
```

The import can outlast the initial health-check grace period. Check for an answer before [selecting Nominatim and geors Geocoding](#pointing-the-app-at-your-geocoder).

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

Check for a green or yellow cluster and a feature with the expected label. If the cluster is red, check disk space, kernel settings and logs. [Select Pelias](#pointing-the-app-at-your-geocoder) and test an address. For an external installation, supply a reachable endpoint. Pelias has no public fallback.
