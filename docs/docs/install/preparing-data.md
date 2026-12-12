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

Check **Admin → Data → OSM** for the source, size and date of the data. The extract can be older than the download. An interrupted download leaves the prior file in place. The example produces `infra/docker/data/osm/europe-monaco.osm.pbf`.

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

Use explicit IDs. `openmapx services build-all` and `openmapx data update` can build installed engines outside your selection. A full update also queues transit work asynchronously. Check each outcome in **Activity**.

### Other engines and formats

- For TileServer GL or local offline packages, run `openmapx data download fonts`. See [map tiles](../guides/map-tiles.md).
- [Photon](../guides/geocoders.md#photon) downloads a prebuilt index. For [Tachyon](../guides/geocoders.md#tachyon), build a country index from a Photon dump before first start and repeat the build for updates.
- Valhalla, Nominatim, Overpass and regol build inside their containers. Overpass also needs `openmapx data convert overpass europe/monaco` after each new extract. [regol](../guides/osm-data-queries.md) reads one PBF directly.
- For regional Nominatim or Overpass replication, set the correct extract's diff feed through `NOMINATIM_REPLICATION_URL` or `OVERPASS_DIFF_URL`. The planet feed can import unrelated changes. Nominatim also needs `NOMINATIM_UPDATE_MODE=continuous` to apply diffs.
- If a source file changes, run `openmapx data link` and restart affected consumers as required. A hardlink keeps the old file until relinked. Producer and consumer paths must share a filesystem. If another job blocks linking, wait for that job to finish and retry.

### Search index and Overture Places

Build the OpenStreetMap code and alias index for a downloaded region. A new extract makes the previous index stale without starting a rebuild.

```bash
openmapx data search-index build europe/monaco
openmapx data search-index status
```

Check the published epoch, record counts and last error. This index serves codes and aliases. For missing ordinary names or addresses, check [business and address search](../developer/discovery-evaluation.md#business-and-address-search).

`openmapx data notable-places build` refreshes the Wikidata index. Check `openmapx data notable-places status`. For [Overture](./configuration.md#overture-maps-pois), `openmapx data overture-sync europe/monaco` runs download, import and matching. Inspect `openmapx data overture-status` before restarting any failed phase. `overture-conflate --restart` discards saved progress.

For nearby places, [publish the prepared sources](../developer/ambient-places-publication.md) separately. A regional preset cannot supply missing source data.

### Transit schedule sources

[Configure MOTIS and add feeds](../guides/transit-engines.md) before syncing. For an existing installation, use **Admin → Data → Transit → Sources → Review transit sync**. Check countries, source count, disk space and warnings. Review again if a preview expires or inputs change. Watch **Activity** until the job finishes, then check [the active dataset](../administration/motis-operations-profiles.md#two-slot-activation-and-recovery).

Use **Credentials** to review required and unused keys. A blank input preserves the existing value. Deletion requires confirmation. Complete the fresh sign-in and check the original job if the mount is pending. Host-owned credentials stay under host control. The host command `openmapx data generate-api-keys` preserves existing values and unused keys. Add `--proposal <id>` to prepare a pending catalog change.

## Building on another host

Use matching releases and runtime images. Stop all consumers on both hosts. In **Data → Prepared transfers**, upload a trusted bundle, validate, review the targets and explicitly confirm import. For the CLI, build and export on the larger host.

```bash
openmapx services build osrm --region europe/monaco
openmapx data export osrm monaco.tar
```

Transfer `monaco.tar` to the serving instance directory. With Data Manager running and consumers stopped, run `openmapx data import monaco.tar`. Check the original job before starting OSRM. Import validates contents, checksums and runtime compatibility. It uses the current configuration without pulling images or starting consumers. If publication succeeded but linking failed or is uncertain, keep consumers stopped until the original operation is resolved.

Bundles support the four build targets above. For MOTIS, run transit sync on the serving host. A dataset promoted by transit sync has no portable build record. An imported MOTIS bundle needs matching catalog pins, destination credentials, stopped slots and fresh local health checks. Valhalla, Nominatim, Overpass and regol have no bundle workflow.

### Transfer limits and storage

Plan same-filesystem staging space for old and new outputs. Default limits are 1 TiB uploaded, 2 TiB expanded, 10,000 entries and 4 TiB in retained stages. Two transfers may run at once, one per administrator. Admission reserves the upload plus 1 GiB and requires known free space. Protect long uploads from proxy buffering and short timeouts. Streams can run for up to 72 hours with a five-minute idle limit.

<details>
<summary>Limit transfers on a smaller server</summary>

Set `infra/docker/artifact-transfer-policy.json` for the operations agent. Invalid policies or insufficient agent memory disable transfers. The following example permits a single 16 GiB upload.

```json
{
  "artifactTransfer": {
    "maxUploadBytes": 17179869184,
    "maxExpandedBytes": 34359738368,
    "maxEntryBytes": 34359738368,
    "maxStageBytes": 68719476736,
    "maxEntries": 10000,
    "maxManifestBytes": 8388608,
    "maxConcurrentTransfers": 1,
    "maxConcurrentTransfersPerPrincipal": 1,
    "maxConcurrentArchiveJobs": 1,
    "memoryBudgetBytes": 268435456
  }
}
```

</details>

## Cleaning up

`openmapx data clean` deletes files immediately, without a preview or stopping consumers. **Never use `data clean all` for routine maintenance.** It removes the entire data tree, including operational records and the erasure journal. [Verify backups](../administration/backup-and-restore.md), stop affected consumers and target only reproducible data such as `fonts`. Download again, relink and check the service before returning it to use.
