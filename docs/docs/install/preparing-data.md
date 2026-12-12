---
title: Preparing data
description: Download source data, build regional artifacts, refresh transit datasets, and move prepared data between hosts.
sidebar_position: 5
---

# Preparing data

Complete [Getting started](./getting-started.md) before running network downloads.
Run the commands below in the instance directory, as the account that runs the
stack. The data-manager must be healthy for downloads, transit sync, and hardlink
application. Build helpers also need local Docker access.

Choose explicit service IDs and the smallest useful region. `build-all` and
`data update` build every installed buildable service, including engines that
are not enabled.

## The data-manager

The data-manager owns `infra/docker/data/`, mounted as `/data`. It downloads
source files, records dataset inventory, and applies hardlinks to consumer paths.
It also runs the transit pipeline, builds the PostGIS place and search indexes,
feeds live and predicted traffic to Valhalla, prepares offline map packages and
reports data coverage. Host effects such as restarting MOTIS go through the
operations agent.
Transit source/job/promotion metadata lives in PostgreSQL; compiled timetable
rows live in MOTIS artifacts.

The host CLI reaches the published loopback port `http://localhost:4000`.
`DATA_MANAGER_HOST_PORT` relocates it; `DATA_MANAGER_URL` can specify an explicit
endpoint. API-to-data-manager traffic uses Docker DNS instead. Mutation endpoints
require a bearer token; the CLI reads its own from
`infra/docker/secrets/data-manager-host-cli-token` and attaches it
automatically. Keep the loopback port private.

## How regions are named

OSM downloads use Geofabrik paths, such as `europe/germany` or
`north-america/us/california`. `planet` selects the worldwide source. Slashes
become hyphens on disk: `europe/germany` becomes
`infra/docker/data/osm/europe-germany.osm.pbf`.

Set `OPENMAPX_REGION` in `.env` to avoid repeating a region. Explicit arguments
win, followed by an engine-specific variable such as `OSRM_REGION`, then the
shared default. A build can use the sole PBF on disk when no region is specified;
it refuses ambiguity when several candidates exist.

Download scope does not filter every other dataset. Photon and BRouter select
their own regional downloads, and transit scope uses country codes or feed IDs.

## Downloading source data

### OpenStreetMap extracts

```bash
openmapx data download osm europe/germany
# With OPENMAPX_REGION set:
openmapx data download osm
```

A successful transfer publishes the PBF under `data/osm/`. Interrupted downloads
do not replace the previous good file. Check disk space before downloading a
larger extract; serving multiple PBFs does not automatically give each consumer
the correct region. Inspect the generated hardlink plan when several inputs exist.

The extract's own header says when its data is current to, which can be well
before the download. Data-manager records it, and the admin panel's
**Data → OSM** page shows it with its age on the OSM card, flagged once it
is more than 30 days old. The card also shows the diff feed the extract names,
which is the feed to give Nominatim (below).

### Transit schedule sources

For a configured MOTIS deployment, sync the requested country subset:

```bash
openmapx data sync --countries de,at,ch
openmapx data source list
```

Sync queues an asynchronous job. It builds a complete candidate dataset in an
inactive MOTIS slot, validates and probes it, then promotes it. The command
returning a job ID does not mean the import has completed. Track the job in the
admin activity/data workflow view and compare requested and active source state.

The lifecycle needs selected MOTIS/staging services, sufficient capacity, and
prepared configuration. Follow [Transit engines](../guides/transit-engines.md)
and [MOTIS operations profiles](../administration/motis-operations-profiles.md)
before the first sync. Do not replace an operating dataset with a manual
stop/build/start sequence for routine feed updates.

Use IDs from `data source list` to disable or re-enable catalog entries:

```bash
openmapx data source disable catalog:de:vbb
openmapx data source enable catalog:de:vbb
```

Add an operator source with its provenance and license:

```bash
openmapx data source add https://example.org/agency-gtfs.zip \
  --name "Example Transit" \
  --region de-be \
  --attribution "Example Transit" \
  --license-spdx CC-BY-4.0
```

The URL above is a placeholder; supply a real feed you may use and its actual
license. `--license-url` is available instead of an SPDX identifier. Add, disable,
remove and enable changes queue a new candidate; failure retains the previous live
sources. Disable preserves metadata and can be reversed. Remove is available only
for operator sources and deletes their saved metadata. Independent backups remain useful for disaster recovery.

Operator URLs must be public HTTP(S) endpoints on default ports and contain no
credentials. Private, loopback, link-local, and reserved targets are rejected,
including after redirects or DNS resolution. Acquisition allows at most five redirects, revalidating and DNS-pinning each hop.
A feed has a 512 MiB compressed limit and a five-minute remote-download deadline.
An unused relay capability expires after ten minutes; once claimed, a ten-minute
total deadline covers download and streaming, and 30 seconds without byte
progress aborts it. Client disconnect or run termination also aborts and deletes
the private archive. The capability is single-use even after failure, and cannot
fall back to exposing the remote URL to the runner. Audit records are limited to
source kind, hostname, duration, byte count, outcome, and successful SHA-256.
Credential headers, where supported, cannot follow cross-origin redirects.
Configure authenticated catalog feeds
through the API-key file:

```bash
openmapx data generate-api-keys
# Edit infra/docker/secrets/transitous-api-keys/api-keys.json, then:
openmapx data sync --countries de
```

Generation reads the exact active paired pins and cached catalog without
refreshing upstream. Use `--proposal <id>` to prepare credentials for a retained
proposal. Existing values and orphaned keys are preserved; no values are printed.
Keep this file private: Data Manager reads it from its read-only directory mount,
and credential-bearing runner inputs stay private. It is not ordinary source data. An optional age key is described in
`infra/docker/secrets/README.md`.

### Map glyphs

```bash
openmapx data download fonts
```

This installs OpenMapTiles glyph PBFs atomically under `data/tile-fonts/`.
`OPENMAPTILES_FONTS_URL` selects a pinned or mirrored archive. Download glyphs
for TileServer GL or local offline-package generation. Hosted-only maps do not
need this step. OpenMapX styles and sprites already ship with the web app.

## Building prepared artifacts

```bash
openmapx services build osrm --region europe/germany
```

The build prepares files, records provenance, renders configuration, and applies
hardlinks. Stop **all** consumers before building or importing:

| Build target | Consumers that must be stopped                                | Output below `data/` |
| ------------ | ------------------------------------------------------------- | -------------------- |
| `osrm`       | `osrm`                                                        | `osrm-graph/`        |
| `otp`        | `otp`                                                         | `otp-graph/`         |
| `pelias`     | `pelias`, `pelias-pip`, `pelias-placeholder`, `elasticsearch` | `pelias/`            |
| `tileserver` | `tileserver`                                                  | `tile-mbtiles/`      |

For example:

```bash
openmapx services stop osrm
openmapx services build osrm --region europe/germany
openmapx services start osrm
```

OSRM, OTP, Pelias, and TileServer builds stage into sibling `.next` directories
and swap only after success. The TileServer build writes the base map and the 3D
view's street detail; with `TILESERVER_BASEMAP=hosted` it writes only street
detail (see [Self-hosting map tiles](../guides/map-tiles.md#street-detail)). Budget space for old and new artifacts together,
including both Pelias Elasticsearch indexes. OSRM skips an unchanged input/image/
profile/traffic build. Other build targets do not all share that cache behavior.

MOTIS has no build target: the managed transit sync acquires its feeds, imports
and probes a candidate and promotes it, including the first dataset on a fresh
installation (see [Self-hosting transit engines](../guides/transit-engines.md)).
Valhalla, Nominatim, Overpass and regol-server prepare data inside their
containers. They have no CLI build hook. [regol-server](../guides/osm-data-queries.md#enabling-regol-server)
reads one PBF directly and rebuilds after a relink. It needs no XML conversion
and does not consume replication diffs.

Nominatim and Overpass can then keep themselves current from a diff feed
instead of a new extract. Both default to the planet feed, which suits only a
planet import: a regional import must follow its extract's feed, or the planet
diffs pull changes from everywhere into the regional database. For Nominatim
set `NOMINATIM_REPLICATION_URL` to that feed and `NOMINATIM_UPDATE_MODE` to
`continuous`; with the default mode `none` it applies no diffs and search stays
at the import's date. For Overpass set `OVERPASS_DIFF_URL`. See
[Configuration](./configuration.md) for each setting.

`services build-all --region europe/germany` currently plans OSRM, OTP,
Pelias, and TileServer GL even when only one is selected. It continues after
individual failures unless given `--fail-fast`. Explicit `services build <ids>`
stops on the first failure unless given `--continue-on-error`. Inspect failures
before starting consumers; a successful later target does not repair an earlier
failure.

### Deriving secondary formats

Overpass needs bzip2-compressed OSM XML:

```bash
openmapx data convert overpass europe/germany
openmapx data link
```

Conversion reads the matching PBF and writes `data/osm-bz2/data.osm.bz2`.
It is a separate step, including after refreshing the PBF; `data update` does
not run this conversion. See [OSM data queries](../guides/osm-data-queries.md).

### Search index and Overture Places

The following examples use Germany; replace it with your prepared region:

```bash
openmapx data search-index build europe/germany
openmapx data search-index status
openmapx data notable-places build
openmapx data notable-places status

# Regional or planet Overture Places synchronization and conflation
openmapx data overture-sync [region]     # end-to-end pull, ingest, and conflation
openmapx data overture-pull [region]     # pull Parquet partitions from STAC catalog
openmapx data overture-ingest [region]   # ingest the newest completed local partition
openmapx data overture-conflate [region] # rebuild OSM <-> Overture GERS entity links
openmapx data overture-status            # inspect active and staging Overture snapshots
openmapx data overture-extract [region]  # extract regional POIs from OSM PBF

```

`overture-sync` runs the pull, ingest, and conflation sequence. Individual
`overture-pull`, `overture-ingest`, `overture-conflate`, and `overture-extract`
commands are available for troubleshooting. `overture-conflate --restart`
discards saved phases; use it only when a full restart is intended.

For global ambient maps, prepare `planet` explicitly with the same PBF for the
format 2 search index and Overture conflation before publishing Planet in the
admin panel. This is a substantial preparation workload. The
[global publication runbook](../developer/ambient-places-publication.md#planet-preparation-restart-and-deployment)
covers checkpoints, capacity, and recovery.

## Inspecting prepared data

**Data → OSM** lists every local OSM extract with pagination,
its recorded region, size and source fingerprint. Downloads record SHA-256
evidence during their checksum pass. Builds and imports record their output
hashes and local file identities; refreshing this page does not hash datasets.

Prepared service data distinguishes **ready**, **missing**, **incomplete**,
**stale** and **unknown**. Empty directories do not establish readiness. A
changed source or output invalidates its recorded evidence, including a
replacement with the same byte size. Legacy build records without source hashes
remain unknown until rebuilt or imported with current evidence. MOTIS also
requires its candidate manifest and imported outputs.

These checks describe prepared artifacts, rather than live routing or database
health. Services such as Valhalla, Pelias, Nominatim, Photon, Overpass and regol-server remain
unknown when authoritative runtime evidence is unavailable. An inspection or
permission failure is shown as unavailable; it is never presented as an empty
successful inventory.

## Sharing data with hardlinks

`data link` renders the current selection and applies its producer/consumer plan:

```bash
openmapx data link
```

Data-manager applies the plan inside its container, so a plan with links to make
or prune needs it running, here and in the link steps of `services build`. With
nothing prepared, `data link` has nothing to do and succeeds. While another data
job runs, it fails with a message to retry once that job has finished.

Correct existing links are kept; stale links are replaced and removed mappings
are pruned. Producer and consumer paths must be on the same filesystem. A
hardlink shares input bytes, while every derived graph or index adds storage.
Replacing a producer file does not update an existing consumer inode until links
are refreshed. Restart consumers after a completed refresh where required.

## Building on another host

Prepare artifacts on a larger machine with the same OpenMapX revision and
runtime image pins. Build records under `data/.openmapx-builds/` record inputs,
images, the selected release and, for a build run from a development checkout,
its commit. Bundles include file checksums; import verifies them and
runtime image compatibility before swapping data.

```bash
# Build host, with source data already downloaded:
openmapx services build tileserver --region europe/germany
openmapx data export tileserver tiles-germany.tar

# Serving host, after transferring the bundle:
openmapx services stop tileserver
openmapx data import tiles-germany.tar
openmapx services start tileserver
```

For direct streaming, both hosts need SSH, the `openmapx` launcher and the
remote instance directory's path:

```bash
openmapx data export tileserver - \
  | ssh serve-host 'cd /srv/openmapx && openmapx data import -'
```

Stop the target consumers before streaming. Export also refuses running
consumers on the build host. Import needs temporary space on the same filesystem
for a private `data/.openmapx-import-<stage>/` directory plus old and new outputs. Run it as the serving
owner whose UID/GID match the containers. Relative paths are resolved from the
invocation directory.

| Service      | Bundled directories                    | Excluded inputs                                     |
| ------------ | -------------------------------------- | --------------------------------------------------- |
| `tileserver` | `tile-mbtiles/`                        | None                                                |
| `osrm`       | `osrm-graph/`                          | Staged PBF                                          |
| `otp`        | `otp-graph/`                           | PBF and ZIP inputs                                  |
| `pelias`     | `pelias/`, including Elasticsearch     | `openstreetmap/` input                              |
| `motis`      | Portable compiled candidate and recipe | Credentials and generated proxy/configuration files |

MOTIS cannot be exported in this release. It is built in place: run the transit
sync on the serving host. Exporting a candidate that transit sync promoted is
planned. Until then `data export motis` refuses, because transit sync writes no
build record; only MOTIS data that was itself imported from a bundle has one. A
MOTIS bundle carries a
portable recipe and compiled candidate tied to the runtime image. The destination
needs the same approved paired catalog pins and required managed credentials.
Import materializes private configuration offline from destination secrets,
preserves slot aliases and does not inherit the source's successful health
check. Stop both MOTIS slots on each host.

Valhalla, Nominatim, Overpass and regol-server have no supported artifact-bundle workflow.
Import applies the already-current generation's hardlink plan without rendering,
pulling images or starting consumers. A nonempty plan needs Data Manager running.
If publication commits but linking fails or remains unknown, keep consumers
stopped and inspect the original operation before starting them. See
[Move prepared data between instances](./managing-services.md#move-prepared-data-between-instances).

## Checking what you have

```bash
openmapx data status
openmapx data status --offline
```

The default view reads data-manager inventory. `--offline` scans local storage
without the daemon; filesystem presence does not establish engine readiness.
For transit desired versus active state, also use `data source list`.

## A full refresh in one command

```bash
openmapx data update europe/germany --countries de --fail-fast
```

This downloads OSM, queues a transit sync, downloads glyphs, builds all installed
prepared-artifact targets, renders, and links. The transit sync is the step that
refreshes MOTIS; the build phase does not touch it. The transit job is
asynchronous; this command is not a wait-for-promotion operation. It does not
stop or restart consumers, filter builds to selected engines, or convert
Overpass input. It can fail if any planned consumer is running. Prefer the
targeted procedures above for routine operating updates.

## Cleaning up

:::danger[Cleanup deletes local files immediately]
`data clean` has no confirmation or dry-run flag and does not stop consumers.
`data clean all` recursively deletes **the entire `infra/docker/data/` tree**,
including operational state and journals, not just reproducible downloads.
Do not use it as routine disk maintenance on an operating instance.
:::

After stopping affected consumers and verifying backups, remove a specific
reproducible data type if needed:

```bash
openmapx data clean fonts
```

Type cleanup removes matching producer and consumer paths and prunes dataset
inventory. Re-download, re-link, and verify consumers before returning them to
service. Inspect [backup and restore](../administration/backup-and-restore.md)
before deleting anything you cannot regenerate.

## Where to go next

- **[Requirements](./requirements.md)** — how region size and engine choice drive
  the RAM and disk you'll need before you start downloading.
- **[How it works](../overview/how-it-works.md)** — the service/integration model
  and how the data-manager fits into a running deployment.

## Transfer limits and storage

Artifact transfers use private stages managed by the operations agent. Uploading
bytes does not validate or install them. The server records the received size and
SHA-256; an interrupted or ambiguous upload must be inspected before starting a
new transfer. Deleting a stage cannot interrupt an unfinished installation.

The default limits are 1 TiB uploaded, 2 TiB expanded and 4 TiB across retained
stages, with two simultaneous transfers and one per administrator. Integration
archives have a separate 200 MiB limit; encrypted instance migration files have a
64 MiB limit. Disk admission reserves the actual declared upload size, not the
expansion ceiling, and requires at least 1 GiB of additional free headroom. Unknown
free capacity blocks admission. A successful upload stays `uploaded` until its
purpose-specific validator accepts it.

Operators can supply `infra/docker/artifact-transfer-policy.json`, mounted
read-only into the agent. Its optional `artifactTransfer` object accepts the
published deployment limits. For example, a smaller installation can use:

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

The supported agent manifest allocates 1 GiB of memory. Larger metadata or
concurrency limits require a matching declared and actual memory allocation;
invalid or incompatible policy disables transfers rather than silently weakening
limits. A missing policy file uses the defaults.

Streams have a five-minute idle limit and a 72-hour total limit, shortened by an
owning job's earlier deadline. Stages expire after 96 hours, while unfinished or
unknown publication work retains its ownership. The shipped Traefik HTTPS
entrypoint permits 72-hour reads and writes without request buffering. These are
entrypoint-wide settings; ordinary API body limits and authentication still apply.
Custom ingress deployments must preserve streaming and compatible timeouts.
