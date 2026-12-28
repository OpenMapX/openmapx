---
title: Prepare local map data
description: Download an OpenStreetMap region, build a routing graph, refresh transit and move prepared data between hosts.
---

# Prepare local map data

Skip these steps if you only use hosted providers. For a local engine, check its [requirements](./requirements.md#engine-sizing), choose the smallest useful region and start with a [working installation](./getting-started.md). Run commands in the instance directory as its owner.

## Check the data service

Run `openmapx data status`. If Data Manager is unavailable, check `openmapx services logs data-manager --tail 100`. It manages `infra/docker/data/` and must be running for downloads, transit sync and nonempty link plans. Keep the loopback port (default 4000) private. The host CLI reads its own token from `infra/docker/secrets/data-manager-host-cli-token`.

`openmapx data status --offline` inspects local files. A file being present does not tell you whether the engine can serve requests.

## Downloading source data

For example, to prepare local OSRM routing in Monaco, enable the service and download a Geofabrik extract.

```bash
openmapx services enable osrm
openmapx data download osm europe/monaco
openmapx data status
```

Check **Admin → Data → OSM** for the source, size and date of the data. The extract can be older than the download. Data Manager runs the download and works on one data job at a time. If you stop the command, the job continues. Follow it in **Activity**. An interrupted download leaves the prior file in place. A download needs the size of the new file plus 5 GiB of free space, because the previous extract stays until the new one is complete. The example produces `infra/docker/data/osm/europe-monaco.osm.pbf`.

Choose the same region when building. An explicit argument overrides engine settings such as `OSRM_REGION`, then the shared `OPENMAPX_REGION` default. Avoid relying on automatic selection when multiple extracts exist. Photon and BRouter use their own regions. Transit uses countries or feed IDs.

## Building prepared artifacts

For a refresh, stop all consumers of the output **before** building. For OSRM use `openmapx services stop osrm`. Skip that command on first setup.

```bash
openmapx services build osrm --region europe/monaco
openmapx services start osrm
openmapx services status osrm
```

Start the service only after the build succeeds. The build prepares a replacement beside the old output, publishes it, renders configuration and links the files. Allow space for both generations. Choose OSRM in the [routing settings](../guides/routing-engines.md) and try two points inside the extract.

| Build target | Stop these consumers                                          | Output under `infra/docker/data/` |
| ------------ | ------------------------------------------------------------- | --------------------------------- |
| `osrm`       | `osrm`                                                        | `osrm-graph/`                     |
| `otp`        | `otp`                                                         | `otp-graph/`                      |
| `pelias`     | `pelias`, `pelias-pip`, `pelias-placeholder`, `elasticsearch` | `pelias/`                         |
| `tileserver` | `tileserver`                                                  | `tile-mbtiles/`                   |

Use explicit IDs to prepare an engine outside your selection. Run `openmapx services build-all --preview` to see every installed build and its consumers. Running it without `--preview` includes unselected engines. If a batch fails, inspect the completed builds before retrying. The batch leaves the new files unlinked.

### Other engines and formats

- For TileServer GL or local offline packages, run `openmapx data download fonts`. See [map tiles](../guides/map-tiles.md).
- For a [worldwide basemap](../guides/map-tiles.md#host-a-worldwide-basemap), use the prebuilt OpenFreeMap archive instead of a planet extract. Preview the transfer with `openmapx data openfreemap download --dry-run`. Monthly replacement is enabled by default in worldwide mode.
- [Photon](../guides/geocoders.md#photon) downloads a prebuilt index. For [Tachyon](../guides/geocoders.md#tachyon), start with [one country and worldwide towns](../guides/geocoders.md#prepare-a-country-index). Use `--dry-run` to preview the size. Without country codes, `openmapx data tachyon download` selects the full catalogue on a new installation and the installed set later. If one file has an unrecognized source, the entire batch fails. Download the other indexes separately and [build the affected country locally](../guides/geocoders.md#build-from-a-photon-dump).
- Valhalla, Nominatim, Overpass and regol build inside their containers. Overpass also needs `openmapx data convert overpass europe/monaco` after each new extract. [regol](../guides/osm-data-queries.md) reads one PBF directly.
- For regional Nominatim or Overpass replication, set the correct extract's diff feed through `NOMINATIM_REPLICATION_URL` or `OVERPASS_DIFF_URL`. The planet feed can import unrelated changes. Nominatim also needs `NOMINATIM_UPDATE_MODE=continuous` to apply diffs.
- If a source file changes, run `openmapx data link` and restart affected consumers as required. A hardlink keeps the old file until relinked. Producer and consumer paths must share a filesystem. If another job blocks linking, wait for that job to finish and retry.

### Search index and Overture Places

Build the OpenStreetMap code and alias index for a downloaded region. A new extract makes the previous index stale. Only the [scheduled refresh](#refresh-the-extract-on-a-schedule) rebuilds it by itself.

```bash
openmapx data search-index build europe/monaco
openmapx data search-index status
```

Check the published epoch, record counts and last error. This index serves codes and aliases. For missing ordinary names or addresses, check [business and address search](../developer/discovery-evaluation.md#business-and-address-search).

`openmapx data notable-places build` refreshes the Wikidata index. Check `openmapx data notable-places status`. For [Overture](./configuration.md#overture-maps-pois), `openmapx data overture-sync europe/monaco` runs download, import and matching. Inspect `openmapx data overture-status` before restarting any failed phase. `overture-conflate --restart` discards saved progress.

For nearby places, [publish the prepared sources](../developer/ambient-places-publication.md) separately. A regional preset cannot supply missing source data.

### Transit schedule sources

[Configure MOTIS and add feeds](../guides/transit-engines.md) before syncing. For an existing installation, use **Admin → Data → Transit → Sources → Review transit sync**. Check countries, source count, disk space and warnings. Review again if a preview expires or inputs change. Watch **Activity** until the job finishes, then check [the active dataset](../administration/motis-operations-profiles.md#two-slot-activation-and-recovery).

On the host, run `openmapx data generate-api-keys`. It adds missing keys to `infra/docker/secrets/transitous-api-keys/api-keys.json` and preserves existing values and unused keys. Add `--proposal <id>` to prepare a pending catalog change. Fill in the required values in this private file and validate the catalog again. Data Manager reads the file on each run. Keep it out of source control and transfer it securely between hosts. For a custom mount, use `--output <path>` with the host file that maps to Data Manager's `TRANSITOUS_API_KEYS_PATH`.

## Building on another host

To move an OSRM driving graph, select OSRM and apply the configuration on both instances. Use the same pinned OSRM image and stop OSRM on both hosts. On the build host, use an OpenStreetMap extract that includes a replication timestamp and bounding box, such as a Geofabrik download. Rebuild older graphs before exporting them. The graph can stay linked into its consumer.

```bash
openmapx services build osrm --region europe/monaco
openmapx data export osrm monaco.tar
```

Transfer `monaco.tar` to the serving instance directory. Send the SHA-256 printed by export through a separate trusted channel. The publisher ID and release in the bundle describe who built it. They are unsigned, so anyone who can replace the bundle can change those fields too.

On the serving host, keep Data Manager running and OSRM stopped. Replace `<hex>` with the 64 hexadecimal digits you received separately.

```bash
openmapx data import monaco.tar --sha256 <hex>
```

Review the publisher instance and release (`local` for a checkout without a pinned release), OpenStreetMap credit and data time, geographic bounds, graph format, space requirement and SHA-256. Type `yes` to publish, then run `openmapx services start osrm`. Import applies the current configuration without pulling images or starting consumers. For unattended imports or a bundle read from standard input (`-`), pass `--yes` with `--sha256`. Without `--sha256`, you must compare the displayed digest yourself before confirming.

Import leaves both the current and previous generations in place if any of these checks fail.

- The supplied SHA-256 must match the complete bundle. The files must match the checksummed manifest.
- The graph must include the transfer metadata and match the OSRM image in the applied configuration. This exact image pin identifies the graph format.
- Consumers must be stopped.
- The data filesystem needs free space for twice the unpacked graph size (the graph and one retained generation) plus 64 MiB. Other services need the unpacked bundle size plus 64 MiB.

### Keep and restore the previous data

Import keeps the data it replaces as the previous generation in `infra/docker/data/.openmapx-previous/<service>/`. One previous generation is kept per service. While an import runs, the data filesystem holds the kept generation, the served data and the unpacked bundle; once the new data is in place, the oldest of them is removed. A local `services build` replaces its output without keeping one.

If the new data does not serve, stop its consumers and restore the previous generation:

```bash
openmapx services stop osrm
openmapx data rollback osrm
openmapx services start osrm
```

Rollback checks the kept files against their recorded checksums and runtime images, publishes them the same way as an import and keeps the data it replaces as the previous generation. Running it again returns to the newer data. If a kept file changed or cannot be read, rollback refuses and leaves both generations as they were. To free space at the cost of the rollback, delete `infra/docker/data/.openmapx-previous/<service>/` while no import or rollback runs.

When an import or rollback reports that its data was not committed, the served data and the kept previous generation are unchanged and you can retry. If it reports that publication succeeded but linking failed, or that the outcome is uncertain, keep consumers stopped until the original operation is resolved with `openmapx control status` and `openmapx control resolve`. An import killed while reading its bundle leaves a partial `infra/docker/data/.openmapx-import-<id>/` directory behind; delete it once no import or rollback runs. A killed rollback can leave the kept generation in such a directory, so resolve its operation before deleting anything.

Bundles support the four build targets above. Export and import require a version 2 build record with source and artifact fingerprints. Rebuild the artifact if its record lacks this evidence. For MOTIS, run transit sync on the serving host; it keeps its previous dataset in [its own slots](../administration/motis-operations-profiles.md#two-slot-activation-and-recovery). Configure feed credentials on the serving host. Transit sync does not produce a transferable bundle. Valhalla, Nominatim, Overpass and regol have no bundle workflow.

## Refresh the applied services

Run `openmapx data update --preview` on the host. Check the region, countries, source steps, builds and services to stop. The preview reads local configuration and files. Download sizes, available releases and the data each service currently serves can still change. If the applied configuration predates this command or the environment has changed, review the service selection and run `openmapx compose render` first.

If you changed the street region for MOTIS, wait for any active jobs to finish and run `openmapx services start data-manager` to apply the new settings before the refresh. If the running Data Manager still expects a different extract, the refresh stops before staging the timetable.

If the refresh links street data to Nominatim or Regol, check that `infra/docker/data/osm/` contains no other PBF extracts. These services each use a single input filename. If the street extract or applied configuration changes before transit starts, check the original job before starting a new refresh.

For example, with only local OSRM routing and hosted maps, the refresh downloads the configured street extract and builds OSRM. It skips transit and map fonts. Stop OSRM before proceeding.

```bash
openmapx services stop osrm
openmapx data update
openmapx services start osrm
openmapx check
```

A region argument requests a street download. `--countries DE,AT` requests a timetable sync. Leave both out to use the applied defaults for the selected services. If the preview includes transit, check that the MOTIS street region matches and that staging can run. Schedule a maintenance window and pass `--allow-transit-restart` to the update. Promotion restarts the live timetable server even after a successful staging test. For a timetable-only refresh with an existing extract use `openmapx data sync`. See [MOTIS operations](../administration/motis-operations-profiles.md).

## Refresh the extract on a schedule

Data Manager can keep the street extract for `OPENMAPX_REGION` current. The schedule is off until you set it in `infra/docker/.env`. This example checks for a new extract every Sunday at 08:00 UTC.

```dotenv
OSM_REFRESH_CRON=0 8 * * 0
```

Apply it with `openmapx services start data-manager` and then `openmapx system converge`. The Data Manager log shows `osm-refresh: scheduled`. To turn the schedule off, remove the line or set it to `off` and apply again.

Each run downloads the extract only if the server has a newer one. It then links the extract to the services that use it and rebuilds the [search index](#search-index-and-overture-places) if you have built one for this region and it is out of date. Follow the jobs in **Activity**.

| Data                                            | After a scheduled download                                                                                     |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Search index                                    | Rebuilt in the same run                                                                                        |
| regol and geors                                 | Build their replacements in the background                                                                     |
| MOTIS streets                                   | Used by the next timetable sync if MOTIS has the same region                                                   |
| Overture links                                  | Matched again by the next retry with `OVERTURE_ENABLED=true`                                                   |
| OSRM, OpenTripPlanner, TileServer GL and Pelias | **Unchanged** until you [build them on the host](#building-prepared-artifacts)                                 |
| Valhalla                                        | **Unchanged** until you [approve a new graph](../guides/routing-engines.md#prepare-or-replace-a-managed-graph) |
| Nominatim and Overpass                          | **Unchanged**. They update through [their own replication](#other-engines-and-formats)                         |

If you use Nominatim or regol, keep only this region's extract in `infra/docker/data/osm/`. With a second PBF there, linking fails and regol keeps its previous data.

Data Manager runs one data job at a time. Choose a time well away from the daily timetable sync at 03:00 UTC, because a large index build can take longer than the hour another scheduled job waits. If the refresh itself waits that long, it logs an error and tries again on its next date. A host operation such as an engine build can postpone linking to the next run, which links the extract even if it has not changed.

## Refreshing data in Admin

Open **Admin → Data → Operations → Refresh source data**. Choose **Preview refresh** and check the downloads, service interruptions and remaining host actions. Confirmation permits any listed MOTIS restart. Confirm within 30 minutes. If the reply is lost, retry **Confirm** in the same dialog to retrieve the original job. If you closed the dialog, check **Activity** before requesting a new preview. An empty preview queues nothing. If the configuration or permissions change, preview again. Follow the job in **Activity**. Admin links selected sources only when their prerequisites succeed and no host builds are pending. To complete prepared builds, use the host workflow above.

Run `openmapx check` after preparation. A healthy service can still be serving old data. [Valhalla](../guides/routing-engines.md#prepare-or-replace-a-managed-graph) requires a separately approved graph build. Restarting it alone keeps the existing graph. Regol builds a replacement database in the background, then geors follows it. Wait for matching input and index evidence and try a search before relying on a change. [Tachyon](../guides/geocoders.md#refreshing-and-sizing) uses a separate host timer.

A later failure can leave completed downloads or a promoted timetable in place. Check **Activity** and `openmapx control status` before retrying. An expired deadline does not prove a worker stopped. Verify the original operation, serving containers and any overdue backups before resolving an unknown outcome.

**Hardlink Sync** uses the configuration last applied on the host. If the selection has changed, apply it on the host first. If the generation changes during a refresh, check the job and the active configuration before retrying the sync. Let a pending cancellation settle before starting another job.

## Cleaning up

**Cleanup Data** in Admin and `openmapx data clean <target>` on the host delete files immediately. [Verify backups](../administration/backup-and-restore.md) and stop affected consumers first. The CLI asks for confirmation, or takes `--yes` in scripts (for example `openmapx data clean fonts --yes`). It has no preview and does not stop consumers. Prefer a single target such as `fonts` or `osm`.

Use `all` to remove every known dataset and its consumer copies. The CLI uses the data types declared by service manifests, including the MOTIS feed proxy configuration. Both cleanup methods keep retained generations, transit slots and unrelated files. OSM cleanup removes Regol’s linked input and the PBFs tracked in Valhalla’s mount. It keeps their built indexes, the routing graph and support databases. The API stores its erasure journal and runtime files separately under `infra/docker/state/api/`.

Download or rebuild the data, restore any required configuration and sync hardlinks before restarting consumers. Check each service before returning it to use.

If Data Manager reports a corrupt dataset inventory, stop cleanup and preserve `infra/docker/data/.data-manager-state.json` and the data it describes. Data Manager and the CLI refuse to rewrite an unreadable inventory or an unsupported version. Stop writers and restore a matching inventory and dataset backup before retrying.
