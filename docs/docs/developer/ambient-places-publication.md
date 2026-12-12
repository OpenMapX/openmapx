---
title: "Publish and recover map labels"
description: "Prepare a region or planet snapshot, check resource limits and recover an interrupted publication."
---

# Publish and recover map labels

The built-in `overlay-ambient-places` layer uses a published snapshot of named destinations from the OSM search index and, when prepared, Overture Places. A publication can cover a small custom region, Germany or the planet. The map shows only eligible, fresh labels that fit the current view.

## Operator workflow and public contract

1. Build the OSM search index for the target region using the existing data workflow. Its state must be `ready`, with a publication timestamp no older than 90 days.
2. Optionally complete Overture Places ingestion and conflation for the installed release. An absent or empty, uninitialized Overture source permits OSM-only publication; populated, unfinished, mismatched or stale sources fail closed.
3. In **Admin → Data → Search & places → Nearby places**, select **Planet**, **Germany** or **Custom region**. Germany requires the ready OSM snapshot for `europe/germany` and, when Overture is initialized, the completed `europe/germany` Overture snapshot. A ready state for a smaller region is rejected. The Germany preset uses `[5.8,47.2,15.1,55.1]` and bounded source-ID batches; custom bounds may lie anywhere within Web Mercator, use ordered west/east coordinates, span at most 0.5 degrees in either direction and contain at most 100,000 OSM rows including linked boundary counterparts, and 100,000 Overture rows. The combined result also cannot exceed 100,000 places. Germany output is capped at 20,000,000 places.
4. Publish and refresh the status card. It shows active/previous generation, source region/epoch/release, dates, counts and errors. Build acceptance is asynchronous (`202`) after acquiring the publication writer lock; acceptance is not proof that publication succeeded. Germany admission also acquires shared OSM/Overture operation locks; busy source preparation receives `409`. Status writes share the writer lock and attempt identity, so a rejected request cannot overwrite or abort the admitted publication. While `building` is true, external status readers can still see the prior completed attempt's dates or error until the candidate transaction commits. The admitting process reports live country phase, processed rows, batch count and staged places separately from the active publication; other processes still report the writer lock.
5. Use **Disable** for discovery fallback, **Enable** to resume, or **Roll back** to switch to the predecessor. Rollback can be repeated to switch back.

If a build fails, inspect the source readiness, freshness, region, and free-space diagnostics before retrying. A `409` means an operation lock is busy; wait for its owner rather than starting a second writer. Planet interruptions expose a durable candidate: use the resume/discard workflow below. Regional/Germany failures roll back their transaction and require a new build. Disable and rollback affect discovery; cached generation tiles remain readable for their lease.

The authenticated admin proxy routes are `/api/admin/ambient-places/{status,build,resume,discard,enabled,rollback}`. Their data-manager counterparts omit `/api/admin`. Mutations use the existing administrator guard, audit log and validated, bearer-authenticated data-manager connection. Public clients read `/api/ambient-places/manifest` (`no-store`), then `/api/ambient-places/tiles/<generation>/<z>/<x>/<y>.mvt`. Errors are not cached; valid tiles are immutable for seven days. Unknown generations return `404`.

The public manifest contains only generation/policy version, publication time, region bounds/name, optional `coverage: "germany"` or `"planet"`, counts, attribution precision and source release provenance. Source filesystem paths/fingerprints and raw ingest state are not exposed by discovery. Format 2 tiles retain public Overture source properties and release, including upstream record identities, alongside captured attribution snapshots. Source publication time means local snapshot publication, not real-world verification of every business. The UI identifies OSM-only versus combined coverage. Filters, missing source coverage, ranking and collisions remain visible limits; the layer is not a complete business directory.

## Planet preparation, restart and deployment

Planet publication is an explicit workload, not an API boot task. On the chosen preparation host, use the existing authenticated data-manager/CLI workflow in order:

```bash
openmapx data download osm planet
openmapx data search-index build planet
openmapx data search-index status
openmapx data overture-sync planet
openmapx data overture-status
```

Wait for each job to finish before the next command. Keep the same downloaded PBF in place throughout both source builds. The OSM snapshot must be `ready`, region `planet`, written by the current search-index builder (its `schema_version`), current fingerprint equal to its published fingerprint, and have a recorded file identity. Overture must be region `planet`, written by the current Overture builder, on one validated Places release, with completed conflation against that exact OSM file identity. Table identities, epochs, release dates, conflation completion/attempt and row counts form the durable source signature. Same-release reconflation also invalidates an interrupted candidate. Older OSM snapshots need rebuilding; merely widening region bounds does not establish worldwide coverage. Absent/empty uninitialized Overture allows explicit OSM-only fallback. A populated invalid Overture snapshot fails closed.

In **Admin → Data → Search & places → Nearby places**, select **Planet**, then **Publish planet snapshot**. The authenticated build body is:

```json
{
  "name": "Planet",
  "bounds": [-180, -85.051129, 180, 85.051129],
  "coverage": "planet"
}
```

A dedicated single-connection client holds the ambient writer and shared source operation locks between short transactions. Its idle/max-lifetime expiration is disabled for this job; backend identity and lock ownership are checked before transactions. Each ordered page reads at most 2,000 source rows and inserts at most 500 features per statement. Feature insertion and checkpoint advancement commit together. The build does not retain a planet-long repeatable-read snapshot. Source replacement still waits for the shared locks; schedule the global build after preparation. Only one candidate may exist. Its detached table and metadata are invisible to public manifest, tile and GERS reads.

After a process/database interruption, status exposes the durable candidate, phase, processed rows, staged count and last error. **Resume planet build** continues that generation only with unchanged source signature and policy. **Discard candidate** removes only unpublished storage, then permits a new build. These administrator actions are validated, audited and maintenance-rate-limited. Their proxy endpoints are `/api/admin/ambient-places/resume` and `/discard`, with body `{"generation":"<candidate UUID>"}`; data-manager counterparts omit `/api/admin`. Resume acknowledges admission with `202`; check status for success. Policy/source changes require discard and rebuild. A running status after process loss is an interrupted candidate when no writer owns the lock. Resume reacquires all admission locks. Discard cannot remove active or retained published data. While the writer is running, competing builds and pointer changes are refused. To interrupt a long build deliberately, stop or restart the data-manager through the existing service controls. Committed pages survive; connection closure releases its source/writer locks. Inspect status before resuming, discarding or changing discovery. There is no separate candidate-cancellation endpoint.

Each planet generation owns an indexed PostgreSQL partition with projected geometry, canonical ID and GERS indexes. Indexes are maintained during committed pages. Final validation checks durable source counts/signatures, then attaches the partition and switches discovery atomically. Each attach attempt waits at most one second for a lock and is retried with growing pauses. A contention failure leaves a resumable candidate and the last good map active. There is no planet-sized final count/index rebuild under the activation lock. Leased generations remain available; expired unreferenced partitions are dropped instead of cascading millions of row deletes. Active/previous generations and the seven-day-plus-one-minute tile lease retain their existing guarantees. Dateline tiles query the opposite edge through its spatial index and shift buffered geometries into the requested world copy. Latitude outside Web Mercator is excluded conservatively. Client decoding normalizes buffered world-copy longitudes before identity reconciliation and selection; this does not relax source coordinate validation.

### Resource sizing and configuration

Budget separately for preparation, the database and serving. Measure a representative indexed generation. Small fixtures cannot predict global throughput or peak storage.

- Preparation volume: current/new planet PBFs, filtered/exported files, retained Overture Parquet, file-backed node index and DuckDB spill. File-backed node locations do not make osmium area/relation assembly memory-free.
- Database volume: active sources plus next-source staging, candidate/component graph workspaces, retained ambient generations plus one candidate, indexes, peak WAL/temporary space, backups and free-space reserve. Exact label propagation can require many disk/SQL rounds on long connected graphs.
- Serving: ordinary bounded viewport reads, database buffer-cache working set, unique geographic cache misses, network egress and CDN cache hit rate. Global coverage expands storage/cache footprint; each request keeps the same limits.

Measure `pg_total_relation_size` for a representative indexed generation. If its measured size is `G`, provision retained ambient storage at least `R × G + G` for `R` retained published generations and one candidate, plus all other database budgets above. At most eight generation slots exist, including a candidate; leases may prevent another build. A weekly publication cadence generally retains fewer versions than daily builds. The conservative publisher admission allowance is **8 KiB per remaining raw source row**, minimum 1 GiB, plus 20 GiB reserve, checked before staging, every committed page and before activation. For example, 200 million raw rows require about 1525.9 GiB working allowance plus 20 GiB at the start; this is a guard, not an estimate of final storage or peak WAL. Other writers can still exhaust space after admission, in which case the candidate fails safely.

| Data-manager setting                 |        Default | Meaning                                                                                                                    |
| ------------------------------------ | -------------: | -------------------------------------------------------------------------------------------------------------------------- |
| `AMBIENT_PLANET_MAX_PLACES`          |    `250000000` | Positive output guard; increase only after sizing the target deployment.                                                   |
| `AMBIENT_PLANET_RESERVE_BYTES`       |  `21474836480` | Positive PostgreSQL-volume safety reserve (20 GiB).                                                                        |
| `OVERTURE_DUCKDB_MEMORY_MB`          |         `2048` | Buffer-manager limit; total RSS can exceed it.                                                                             |
| `OVERTURE_DUCKDB_THREADS`            |            `4` | Preparation parallelism, validated 1 to 64.                                                                                |
| `OVERTURE_DUCKDB_TEMP_MB`            |        `32768` | Maximum per-process spill (32 GiB); allocated in a unique directory under `/data/overture/duckdb-tmp`, removed after exit. |
| `OVERTURE_INGEST_BYTES_PER_ROW`      |         `4096` | PostGIS staging admission allowance per contracted Overture row (4 KiB), minimum 4 GiB or 1.5× the active schema size.     |
| `OSMIUM_PLANET_INDEX_ESTIMATE_BYTES` | `137438953472` | File-backed node-index admission allowance (128 GiB), plus 5 GiB free on the source volume; adjust for the selected PBF.   |

These settings are forwarded by the data-manager service manifest and can be set through its existing deployment configuration. Unset, empty or whitespace-only values use the documented defaults; nonblank invalid or nonpositive values fail validation. The data-manager image pre-installs checksum-pinned DuckDB extensions under `/opt/duckdb/extensions` and disables runtime autoinstall; for local host runs outside the container, install `httpfs`, `spatial`, `postgres`, and `h3 FROM community` into `~/.duckdb/extensions` and set `OVERTURE_DUCKDB_EXTENSION_DIR="$HOME/.duckdb/extensions"`. Increase the service's memory/CPU resource limits separately for full source preparation; its 8-GiB default is not a planet preparation promise. Overture pull admission additionally uses 512 bytes per selected STAC row as a working allowance; ingest/conflation apply their existing database guards. Exact assignment admits at most 512 nodes per side and 50,000 edges per component; dense neighborhoods are bounded too. Oversized source clusters fail closed and require investigation, rather than silently dropping matches.

The approach follows [OSM planet distribution](https://planet.openstreetmap.org/), [Overture cloud sources](https://docs.overturemaps.org/getting-data/cloud-sources/), [osmium index types](https://docs.osmcode.org/osmium/latest/osmium-index-types.html), [DuckDB resource settings](https://duckdb.org/docs/current/configuration/overview), [PostgreSQL locking](https://www.postgresql.org/docs/current/explicit-locking.html) and [partitioning](https://www.postgresql.org/docs/17/ddl-partitioning.html). The object-storage alternative follows the [PMTiles deployment model](https://docs.protomaps.com/deploy/); it remains a separate export/distribution decision.

## Publication, retention and identity

Publish only after validating the exact source snapshot and its coverage, policy and attribution. Capture per-field Overture contributors using the actual JSON Pointer inheritance chain. A source credited for a phone number need not own the displayed name. Keep the original catalogue and source IDs with the snapshot. Never reconstruct historical credits from today's supplier list.

Preserve a last complete generation until activation. Retain served generations while their tile leases are valid. Disable affects discovery. It cannot revoke an immutable tile already cached by a browser or CDN. Rollback reselects an available predecessor, subject to the same client freshness checks.

## Client behavior

The web client treats a usable publication as ordinary map content. The built-in integration declares a map layer, but no layer-selector entry, legend or overlay state; its map host mounts it whenever integration metadata enables it. One component-owned hook discovers the manifest every 60 seconds, validates versions 1 and 2, and yields a publication only when it is enabled and every source is within the 90-day freshness limit. Successful absent, disabled or stale replies clear the content. A failed refresh keeps only a still-fresh generation that this mounted component already discovered from the same API origin; unmount or an origin change cancels the request and releases handlers, identities, sources and credits. A late reply is ignored, and a remount rediscovers.

See [the publication jobs](https://github.com/OpenMapX/openmapx/tree/main/services/data-manager/src/jobs/ambient-places), [API routes](https://github.com/OpenMapX/openmapx/blob/main/apps/api/src/routes/ambient-places.ts) and [map layer](https://github.com/OpenMapX/openmapx/tree/main/integrations/overlay-ambient-places) when changing identifiers, retention or visibility.
