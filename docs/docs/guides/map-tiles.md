---
title: Choose or host map tiles
description: Choose online or local maps, build tiles and fonts, add satellite imagery or restore a working map archive.
---

# Choose or host map tiles

Choose where browsers get vector tiles and fonts. Keep credits visible for OpenStreetMap, OpenMapTiles and your provider. [Satellite imagery](#satellite-imagery), [search](./geocoders.md) and other services have separate settings.

| Map                                              | Who receives tile requests                                                                            | What you maintain                             |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| [Online OpenFreeMap](#online-openfreemap)        | OpenFreeMap                                                                                           | Approval and access to the service            |
| [Local region](#tileserver-gl-inputs)            | Your instance, with [optional hosted tiles outside the region](#show-a-map-beyond-your-local-extract) | An OpenStreetMap extract and a regional build |
| [Local worldwide map](#host-a-worldwide-basemap) | Your instance                                                                                         | A planet archive and replacement space        |

Run host commands from the instance directory as its owner. For local maps, start with [Data Manager running](../install/preparing-data.md#check-the-data-service).

## Online OpenFreeMap

1. Review [OpenFreeMap’s privacy policy](https://openfreemap.org/privacy/). Visitors send their IP address, tile coordinates and font requests to the provider.
2. In **Admin → Settings → Map**, choose **OpenFreeMap** under **Hosted vector basemap**. Enable **Allow OpenFreeMap online maps** only if authorized to accept the terms. Save and reload.
3. Zoom in until streets and labels appear. Check the credits. If the map stays blank, check **Local queries only** under **Admin → Settings → Data use**. It blocks these requests even with approval.

`BASEMAP_PROVIDER=openfreemap` and `BASEMAP_ONLINE_APPROVED=true` in `infra/docker/.env` override Admin. Automatic selection and saved MapTiler preferences cannot enable online vectors. Managed tiles take precedence and use local fonts. If the configuration API fails, the page tries local `/tiles` paths. Restore the API and reload before changing providers.

## Show a map beyond your local extract

By default, the map stays local. If you enable hosted tiles outside coverage, **OpenFreeMap supplies any tile that crosses the boundary**, including its local part. For small extracts, almost every tile may be hosted until you zoom well inside the region. Above zoom 14 the map enlarges zoom 14 tiles from the same source.

1. [Build local tiles](#tileserver-gl-inputs) from a recorded regional download. Remove custom tile overrides. For an older installation, rebuild, run `openmapx data link` and start TileServer GL again.
2. [Approve OpenFreeMap](#online-openfreemap), enable **Use hosted tiles outside local coverage**, save and reload.
3. Check `/api/map-config` for `fallbackCoverage` and `fallbackRevision`. Move outside the region. The browser requests TileJSON metadata and tiles directly, revealing the viewed area and visitor IP. Look for OpenFreeMap in the credits.

This setting covers the main map, car map and mobile shell. Embedded maps, share previews, minimaps and offline packages stay local. Missing local tiles, worldwide archive outages and gaps in street detail never trigger hosted requests.

<details>
<summary>The map stays local outside the region</summary>

OpenMapX checks the archive opened by TileServer GL against its build record. Allow time for verification. A fresh extract download alone changes nothing. A copied archive without matching evidence, an unavailable service or an unsplit boundary across the antimeridian prevents fallback.

The browser checks the revision before fetching metadata and each group of hosted tiles. Revoking approval or changing archives stops new hosted requests from the old map. Reload after switching regions.

</details>

## Host a worldwide basemap

[OpenFreeMap](https://openfreemap.org/) publishes worldwide PMTiles archives. Only the server contacts OpenFreeMap for releases, revealing its IP address. Routing, search and [street detail](#street-detail) can stay regional.

### Plan disk space and updates

Allow about 200 GB on a local filesystem supporting hard links for two releases of about 88 GB each. Add space for fonts, regional data and offline packages. The downloader reserves 5 GiB beyond the remaining download. Open files can delay space reclamation.

**Worldwide mode replaces the archive automatically.** Data Manager checks at 03:00 on the first day of each month in its container time zone. Each replacement downloads a full file in resumable ranges. Twelve replacements can transfer about 1 TB.

To change or disable the schedule, edit `infra/docker/.env`. [Apply the Data Manager configuration](../install/configuration.md#deployment-settings) after changes.

```dotenv
# Every Sunday at 04:30
OPENFREEMAP_REFRESH_CRON="30 4 * * 0"
# Or disable scheduled checks and replacements
# OPENFREEMAP_REFRESH_CRON=off
```

If only one copy fits, disable the schedule. Replacing the archive in place is unsafe.

<details>
<summary>Replace an archive when only one copy fits</summary>

Plan downtime. Stop Data Manager and TileServer GL. Copy all of `infra/docker/data/openfreemap/` to external storage, preserving hard links. Verify the backup against the SHA-256 from `openmapx data openfreemap status` before freeing space. Repeat the initial installation.

To restore, stop both services, put the verified directory back and run `openmapx data openfreemap recover` before starting them.

</details>

### Install and verify

Preview the size and date. The first installation is manual.

```bash
openmapx data openfreemap download --dry-run
```

If the download fits, stop an existing TileServer GL before activation. Skip the font download if the glyphs are already installed.

```bash
openmapx data download fonts
openmapx services enable tileserver
openmapx data openfreemap download
openmapx data openfreemap activate
```

Set `TILESERVER_BASEMAP=openfreemap` in `infra/docker/.env`. Remove explicit tile and glyph URL overrides and use the OpenMapX style. Leave `BASEMAP_PROVIDER` alone. It selects a hosted provider.

```bash
openmapx services start tileserver api
openmapx services start data-manager
openmapx system converge
openmapx data openfreemap status
curl -fsS http://127.0.0.1:8080/data/world.json
curl -fsS http://127.0.0.1:8080/data/world/0/0/0.pbf -o /dev/null
curl -fsS http://127.0.0.1:8080/fonts/Noto%20Sans%20Regular/0-255.pbf -o /dev/null
```

`system converge` applies pending changes to running services. [Check for remaining differences](../install/configuration.md#deployment-settings), especially for Data Manager. Adjust the probe port if needed. Compare the served `osm_date` with the active OSM date in `status`. Reload the map, check labels in a distant city and keep the OpenFreeMap, OpenMapTiles and OpenStreetMap credits visible. Browser and proxy caches can show older tiles until they expire.

<details>
<summary>Add regional street detail or switch back to regional tiles</summary>

Bulk builds skip TileServer GL in this mode. For optional [street detail](#street-detail), prepare a regional extract, stop TileServer GL, run `openmapx services build tileserver --region europe/germany` with your region and start the service again. The build refuses to replace an existing regional `tiles.mbtiles`. Back it up outside the build directory first and move it aside.

To revert, restore or [build local tiles](#tileserver-gl-inputs) with `TILESERVER_BASEMAP=build`, then apply all three services again. Switching modes leaves the world archive on disk.

</details>

### Refresh or recover the map

Run `openmapx data openfreemap refresh` to trigger the scheduled workflow immediately, even with scheduling off. It checks the running server and verifies the active file before recycling an older rollback copy. It validates the download against the published SHA-256, archive metadata and sample tiles before switching.

TileServer GL briefly reloads. If the new date and a tile cannot be served, OpenMapX restores the previous file and holds the failed release. Check Data Manager logs and repeat the probes above.

Check `openmapx data openfreemap status` before taking action.

- Run `openmapx data openfreemap rollback` to return to the previous copy. Verify the served date again. The rejected copy is held so the next timer cannot immediately undo your decision.
- For manual replacement, use `download` and `activate` as above. If the second slot contains a previous copy, `openmapx data openfreemap prune --previous --yes` gives up that rollback option. A manual download or held release pauses automatic replacement.
- Repeat an interrupted download to resume it. If the pinned release disappeared or the checksum failed, `openmapx data openfreemap prune --staged --yes` discards a partial, staged or held copy and allows a new attempt.
- If the switch receipt in `infra/docker/data/openfreemap/state.json` has an unsupported version, preserve both map files and the receipt. Use the matching OpenMapX version or restore the complete OpenFreeMap directory from a consistent backup. Do not edit the version or delete the receipt.
- After an interrupted switch, run `openmapx data openfreemap recover`. It finishes an interrupted rollback, restores the last committed map after an interrupted upgrade or completes a first installation. It verifies the archive before relinking it. If a partial file was replaced outside OpenMapX, move it aside before resuming. Check the probes again before pruning anything.

## Build local tiles {/* #tileserver-gl-inputs */}

Reserve space for the OpenStreetMap extract, build workspace, active tiles and replacements. For a larger build host, see [Preparing data](../install/preparing-data.md). To keep a hosted base map and add only street detail, [choose that mode first](#street-detail).

Use `TILESERVER_BASEMAP=build` in `infra/docker/.env` for a regional basemap (the default). Stop a running server with `openmapx services stop tileserver` before rebuilding.

<details>
<summary>Choose a builder and size its workspace</summary>

`PLANETILER_ENGINE=auto` selects Rust for regional street detail alone (`TILESERVER_BASEMAP=hosted` or `openfreemap`). It selects Java when building both archives or processing a planet PBF. Override with `rust` or `java`. The CLI prints the image and pulls it if needed.

Java can fetch parts of the water and lake datasets for regional basemaps. [Planetiler Rust](https://github.com/iandees/planetiler-rust) downloads the full supporting archives. It uses a pinned development build. Some merged shapes and transliterations can differ. Use Java for planet builds until you verify Rust at that scale.

`PLANETILER_WORK_DIR` holds scratch space and cached sources. Preserve sparse files in Java cache backups or budget for their full size. `PLANETILER_JAVA_TOOL_OPTIONS` controls the Java heap only. Java prints it at startup, so keep secrets out. Use `OPENMAPTILES_FONTS_URL` for a trusted font mirror.

</details>

Download glyphs and an extract for your region. Skip inputs you already have.

```bash
openmapx data download fonts
openmapx data download osm europe/germany
openmapx services enable tileserver
openmapx services build tileserver --region europe/germany
openmapx services start tileserver
```

Planetiler writes `street_detail.mbtiles` and, when building a basemap, `tiles.mbtiles` under `infra/docker/data/tile-mbtiles/`. If Planetiler fails, restart the service to serve the previous archives or change the engine and retry while the service is stopped. If the CLI reports an error after replacing the archives, check the files and resolve the error before restarting.

Check TileJSON, a vector tile and a font range on the Docker host. The last two commands return silently on success. Skip the `openmapx` checks in street-detail-only mode.

```bash
curl -fsS http://127.0.0.1:8080/data/openmapx.json
curl -fsS http://127.0.0.1:8080/data/street_detail.json
curl -fsS -o /dev/null http://127.0.0.1:8080/data/openmapx/0/0/0.pbf
curl -fsS -o /dev/null 'http://127.0.0.1:8080/fonts/Noto%20Sans%20Regular/0-255.pbf'
```

Run `openmapx services start api` to pick up the changed selection, then reload the map and zoom into the extract. If streets are missing, check `/tiles/data/openmapx.json` through the public origin and the proxy route. If labels are missing, check the font URL.

### Tile and font URLs {/* #use-another-tile-server */}

OpenMapX uses managed `/tiles/data/openmapx.json` or `/tiles/data/world.json`, `/tiles/fonts` and bundled sprites. Legacy browser tile, style and font URL settings do not authorize a custom origin. Remove those overrides when switching to the managed service. Use [operator imagery](#satellite-imagery) for a local raster dataset.

## Street detail

TileServer GL advertises `street_detail.mbtiles` at `/tiles/data/street_detail.json`. The 3D view uses it for lanes, crossings, road signs and other street objects inside the extract. Rebuild an older archive if signs or lane highlights are missing.

To serve only street detail, set `TILESERVER_BASEMAP=hosted` before building. The next successful build **removes the previous local base archive**. The map then uses the hosted provider and local street detail. Check outbound access and attribution before switching. To restore local base tiles, set `TILESERVER_BASEMAP=build` and rebuild.

## Relief and contours

Hosted terrain, contours and cycling raster tiles are unavailable. A vector choice, API key or custom URL does not enable them. The default map remains usable without relief. Check [Mapterhorn’s credits](https://mapterhorn.com/attribution/) and [access conditions](https://mapterhorn.com/data-access/) separately for any other use of its data.

## Satellite imagery

Choose **Satellite imagery** independently of vectors in **Admin → Settings → Map**. The map requests imagery when you select **Satellite**. At higher zoom the map enlarges the last available level. Gaps do not trigger a different provider. NASA GIBS in **Map details** is a separate dated scientific overlay.

### Serve local imagery

For **operator**, use a Web Mercator XYZ WebP dataset that you control and may serve publicly with a plain-text credit. Put files at `infra/docker/data/imagery/<id>/<z>/<x>/<y>.webp` on the host. Use a new immutable ID for every release, with lowercase letters, digits and hyphens. Allow the API user to read the files without symlinks.

In `infra/docker/.env`, set the dataset ID, exact credit, bounds in west/south/east/north order, tile size (256 or 512) and highest available zoom (0 to 22).

```dotenv
OPERATOR_IMAGERY='{"id":"survey-v1","credit":"© Example Survey Office","bounds":[5,47,16,56],"tileSize":512,"maxZoom":13}'
BASEMAP_IMAGERY=operator
```

Run `openmapx services start api`. Reload and inspect `/api/map-config` for `imagery.available` and `imagery.endpoint`. Select **Satellite** inside the bounds and check the credit. If no image appears, check the dataset ID, XYZ row direction, mount permissions and coverage. To disable imagery set `BASEMAP_IMAGERY=off`, run `openmapx services start api` and reload. Local datasets remain on disk.

### Serve MapTiler imagery

1. Verify that your written agreement covers forwarding satellite tiles through this public API, map display with labels, navigation, supported clients and any permitted exports.
2. In **Admin → Settings → Map**, configure the server key, select **MapTiler** under **Satellite imagery** and confirm **Written approval for the MapTiler satellite proxy**. Save.
3. [Approve](../administration/integrations-administration.md#data-use-policy) `maptiler-satellite` under **Admin → Settings → Data use → Approved source IDs**. New credentials require fresh approval. **Local queries only** suspends MapTiler.

The key stays on the server. Requests count toward your quota. The proxy uses no shared cache. Update older clients and clear previously cached third-party content from clients and downstream caches before resuming service.

## Offline packages

[Offline maps](../features/offline-maps.md) require local glyphs and either `tiles.mbtiles` or the active worldwide PMTiles archive. Packages contain checksummed vector data, fonts, coverage and attribution. They omit terrain, street detail and forests. Existing downloads keep their original data after a server rebuild. Prepare and download the area again to refresh it.

The server stores up to 32 prepared packages or 20 GB. When it needs room, it deletes the oldest ones that nobody requested in the last 24 hours. Areas already on a device stay there. Change the limits with `OFFLINE_PACKAGE_MAX_COUNT` and `OFFLINE_PACKAGE_MAX_TOTAL_BYTES` in `infra/docker/.env`.

## Martin overlays

Martin serves traffic-flow tiles from PostGIS independently of the base map. You need a flow provider such as [OpenConditions](./openconditions.md) to get traffic data.

Generate a unique value with `openssl rand -hex 32` and set `MARTIN_DB_PASSWORD` in `infra/docker/.env`. During a database maintenance window, apply the password and start Martin.

```bash
openmapx services start postgis
openmapx services enable martin
openmapx services start martin
openmapx services start api
curl -fsS http://127.0.0.1:3002/health
```

Check the traffic layer and `openmapx services logs martin`. For `no flow tile provider is installed`, check that the provider is running and granted its `segment_flow` function. For `permission denied`, check grants on underlying tables. If a restore recreated the roles, restart the provider to reapply its grants. Avoid broadening database permissions to fix a missing tile.

Martin connects as `openmapx_tiles`. Its tile functions run as `openmapx_tiles_owner`, which can read data granted by **all** flow providers. When several providers qualify, the first schema alphabetically supplies the tiles. Install only providers you trust with one another's data and restrict database schema creation. See [database roles](../install/configuration.md#database-roles).
