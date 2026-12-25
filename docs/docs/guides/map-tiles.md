---
title: Choose or host map tiles
description: Set the base map provider, build local vector tiles and glyphs, or add street detail, terrain and traffic overlays.
---

# Choose or host map tiles

To use [OpenFreeMap](https://openfreemap.org/) online, open **Admin → Settings → Map**. Choose **OpenFreeMap** under **Hosted vector basemap** and enable **Allow OpenFreeMap online maps** only if you are authorized to accept the service terms. Browsers send IP addresses, tile coordinates and font requests to OpenFreeMap. Review its [privacy policy](https://openfreemap.org/privacy/). Save and reload. The equivalent settings in `infra/docker/.env` are `BASEMAP_PROVIDER=openfreemap` and `BASEMAP_ONLINE_APPROVED=true`. Environment values override Admin.

**Local queries only** blocks these requests even with approval. Automatic selection and saved MapTiler preferences cannot enable hosted vectors. For local maps, [build local tiles](#tileserver-gl-inputs) or [host a worldwide archive](#host-a-worldwide-basemap). Managed tiles take precedence and use local fonts. A local request failure does not trigger a hosted fallback. If the public configuration API fails, the page tries conventional `/tiles` paths. Restore the API and reload before changing providers.

OpenMapX supplies its own light and dark styles and sprites. Keep the map credits visible, including OpenStreetMap, OpenMapTiles and the selected provider. Review terrain, imagery, [search](./geocoders.md) and other external requests separately.

## Show a map beyond your local extract

If you host a region such as Germany, the main map can use a hosted provider elsewhere. This is off by default. In **Admin → Settings → Map**, approve OpenFreeMap as described above, enable **Use hosted tiles outside local coverage**, save and reload the map. A verified regional archive is required.

The main map, the car map and the mobile shell use this setting. Embedded maps, share previews, minimaps and offline packages continue to use local tiles only.

OpenMapX checks the archive opened by TileServer GL against its build record. Downloading a new extract has no effect on a running map. A copied archive without matching build evidence, an unavailable service or an unsplit boundary across the antimeridian leaves the map local. To enable fallback on an older installation, [build local tiles](#tileserver-gl-inputs) from a recorded regional download, run `openmapx data link` and start TileServer GL again. Allow time at startup to check the archive. Remove old custom tile overrides.

With approval enabled, check `/api/map-config` for `fallbackCoverage` and `fallbackRevision`. The browser checks the current revision before requesting hosted metadata and before each group of hosted tiles. A revoked approval or a changed archive stops new hosted requests from the old map. Reload after switching regions. Missing local tiles, worldwide archive outages and gaps in street detail do not trigger this backup.

Each vector tile comes from one source. Only tiles wholly inside the boundary stay local. The hosted provider supplies every outside or crossing tile, including the part inside the extract. For a very small region almost everything may be hosted. Local tiles appear only at high zoom well inside the boundary. Above zoom 14 the map enlarges zoom 14 tiles and keeps their original source. Local street detail ends at the boundary.

The first hosted tile also triggers a request for the provider’s TileJSON metadata. Tile coordinates reveal roughly where people look. OpenFreeMap receives the browser’s IP address directly. The hosted provider appears in the map credits alongside OpenStreetMap and OpenMapTiles while its tiles are visible.

## Host a worldwide basemap

Use the [OpenFreeMap planet archive](https://btrfs.openfreemap.com/) to serve worldwide vector tiles without building them from an OpenStreetMap extract. This changes the basemap only. You can still run regional routing, search and street detail. The server contacts OpenFreeMap to check and download releases, exposing its IP address. Browsers fetch the managed tiles and fonts locally. The regional hosted fallback stays off for this source, even during an outage.

### Plan disk space and updates

Each release is one PMTiles file, about 88 GB. A replacement downloads the entire new file in resumable ranges. Budget around 200 GB for two generations on one local filesystem supporting hard links, plus space for fonts, any existing regional data and offline packages. The downloader requires 5 GiB free beyond the remaining download. Open files can delay space reclamation.

**Automatic replacement is on by default in worldwide mode.** Data Manager checks at 03:00 on the first day of each month in its container time zone. At current sizes, twelve replacements transfer about 1 TB. Set one of these values in `infra/docker/.env` to change the schedule or opt out, then run `openmapx services start data-manager` to apply changes.

```dotenv
# Every Sunday at 04:30
OPENFREEMAP_REFRESH_CRON="30 4 * * 0"
# Or disable scheduled checks and replacements
# OPENFREEMAP_REFRESH_CRON=off
```

With space for only one copy, disable the schedule. There is no in-place update. To replace it, plan downtime, stop Data Manager and TileServer GL, copy the entire `infra/docker/data/openfreemap/` directory to external storage preserving hard links, and verify the backup against the SHA-256 from `status` before freeing space. Repeat the initial installation. To restore, stop both services, put the verified directory back and run `openmapx data openfreemap recover` before starting them.

### Install and verify

From the instance directory, preview the exact size and date. The first download and activation are always manual. Stop an existing TileServer GL before initial activation. Skip the font download if the glyphs are already installed.

```bash
openmapx data openfreemap download --dry-run
openmapx data download fonts
openmapx services enable tileserver
openmapx data openfreemap download
openmapx data openfreemap activate
```

Set `TILESERVER_BASEMAP=openfreemap` in `infra/docker/.env`. Remove explicit tile and glyph URL overrides and use the OpenMapX style. Leave `BASEMAP_PROVIDER` alone. It selects a hosted provider.

```bash
openmapx services start data-manager tileserver api
openmapx data openfreemap status
curl -fsS http://127.0.0.1:8080/data/world.json
curl -fsS http://127.0.0.1:8080/data/world/0/0/0.pbf -o /dev/null
curl -fsS http://127.0.0.1:8080/fonts/Noto%20Sans%20Regular/0-255.pbf -o /dev/null
```

Adjust the port if you changed it. Compare the served `osm_date` with the active OSM date in `status`. Reload the map, check labels in a distant city and keep the OpenFreeMap, OpenMapTiles and OpenStreetMap credits visible. Browser and proxy caches can show older tiles until they expire.

Bulk builds skip TileServer GL in this mode. For optional [street detail](#street-detail), prepare a regional extract, stop TileServer GL, run `openmapx services build tileserver --region europe/germany` with your region and start the service again. The build refuses to replace an existing regional `tiles.mbtiles`. Back it up outside the build directory first and move it aside. To revert, restore or [build local tiles](#tileserver-gl-inputs) with `TILESERVER_BASEMAP=build`, then apply all three services again. Switching modes leaves the world archive on disk.

### Refresh or recover the map

Run `openmapx data openfreemap refresh` to trigger the scheduled workflow immediately, even with scheduling off. It checks the running server and verifies the active file before recycling an older rollback copy. It validates the download against the published SHA-256, archive metadata and sample tiles before switching. TileServer GL briefly reloads. If the new date and a tile cannot be served, OpenMapX restores the previous file and holds the failed release. Check Data Manager logs and repeat the probes above.

Use `openmapx data openfreemap status` before taking action:

- Run `openmapx data openfreemap rollback` to return to the previous copy. Verify the served date again. The rejected copy is held so the next timer cannot immediately undo your decision.
- For manual replacement, use `download` and `activate` as above. If the second slot contains a previous copy, `openmapx data openfreemap prune --previous --yes` gives up that rollback option. A manual download or held release pauses automatic replacement.
- Repeat an interrupted download to resume it. If the pinned release disappeared or the checksum failed, `openmapx data openfreemap prune --staged --yes` discards a partial, staged or held copy and allows a new attempt.
- If the switch receipt in `infra/docker/data/openfreemap/state.json` has an unsupported version, preserve both map files and the receipt. Use the matching OpenMapX version or restore the complete OpenFreeMap directory from a consistent backup. Do not edit the version or delete the receipt.
- After an interrupted switch, run `openmapx data openfreemap recover`. It finishes an interrupted rollback, restores the last committed map after an interrupted upgrade or completes a first installation. It verifies the archive before relinking it. If a partial file was replaced outside OpenMapX, move it aside before resuming. Check the probes again before pruning anything.

## Build local tiles {/* #tileserver-gl-inputs */}

Start with a working [installation](../install/getting-started.md) and Data Manager. Reserve space for the OpenStreetMap extract, build workspace, active tiles and replacements. For a larger build host, see [Preparing data](../install/preparing-data.md). To keep a hosted base map and add only street detail, [choose that mode first](#street-detail).

Choose the builder in `infra/docker/.env` before running the build. With `PLANETILER_ENGINE=auto` (the default), the CLI uses Rust to reduce memory use when building only regional street detail (`TILESERVER_BASEMAP=hosted` or `openfreemap`). It uses Java when building both archives or processing a planet PBF.

Set `PLANETILER_ENGINE=rust` or `PLANETILER_ENGINE=java` to use that engine for the entire build. The CLI prints the selected image and only pulls it if needed. Java can download just the parts of the water and lake datasets needed for a regional basemap. [Planetiler Rust](https://github.com/iandees/planetiler-rust) downloads the full supporting archives for a basemap. Its image is pinned to a development build. Some merged shapes and transliterated names can differ. Use Java for planet builds until you have verified Rust at that scale.

From the instance directory, download the glyphs and an extract for your region. Skip inputs you already have. For **rebuilds**, stop the running server with `openmapx services stop tileserver` before replacing archives.

```bash
openmapx data download fonts
openmapx data download osm europe/germany
openmapx services enable tileserver
openmapx services build tileserver --region europe/germany
openmapx services start tileserver
```

Planetiler writes `street_detail.mbtiles` and, when building a basemap, `tiles.mbtiles` under `infra/docker/data/tile-mbtiles/`. If Planetiler fails, restart the service to serve the previous archives or change the engine and retry while the service is stopped. If the CLI reports an error after replacing the archives, check the files and resolve the error before restarting.

Use `PLANETILER_WORK_DIR` for scratch space and cached sources. When backing up Java’s sparse cache files, check that the copy preserves sparse files or allow for their full size. `PLANETILER_JAVA_TOOL_OPTIONS` controls the Java heap and has no effect on Rust. Keep secrets out of this setting because Java prints it at startup. Use `OPENMAPTILES_FONTS_URL` for a trusted font mirror.

Check TileJSON, a vector tile and a font range on the Docker host. The last two commands return silently on success. Skip the `openmapx` checks in street-detail-only mode.

```bash
curl -fsS http://127.0.0.1:8080/data/openmapx.json
curl -fsS http://127.0.0.1:8080/data/street_detail.json
curl -fsS -o /dev/null http://127.0.0.1:8080/data/openmapx/0/0/0.pbf
curl -fsS -o /dev/null 'http://127.0.0.1:8080/fonts/Noto%20Sans%20Regular/0-255.pbf'
```

Run `openmapx services start api` to pick up the changed selection, then reload the map and zoom into the extract. If streets are missing, check `/tiles/data/openmapx.json` through the public origin and the proxy route. If labels are missing, check the font URL.

### Use another tile server

OpenMapX uses managed `/tiles/data/openmapx.json` or `/tiles/data/world.json`, `/tiles/fonts` and bundled sprites. Legacy browser tile, style and font URL settings do not authorize a custom origin. Remove those overrides when switching to the managed service. Use [operator imagery](#satellite-imagery) for a local raster dataset.

## Street detail

TileServer GL advertises `street_detail.mbtiles` at `/tiles/data/street_detail.json`. The 3D view uses it for lanes, crossings, road signs and other street objects inside the extract. Rebuild an older archive if signs or lane highlights are missing.

To serve only street detail, set `TILESERVER_BASEMAP=hosted` before building. The next successful build **removes the previous local base archive**. The map then uses the hosted provider and local street detail. Check outbound access and attribution before switching. To restore local base tiles, set `TILESERVER_BASEMAP=build` and rebuild.

## Relief and contours

Hosted terrain, contours and cycling raster tiles are unavailable. A vector choice, API key or custom URL does not enable them. The default map remains usable without relief. Check [Mapterhorn’s credits](https://mapterhorn.com/attribution/) and [access conditions](https://mapterhorn.com/data-access/) separately for any other use of its data.

## Satellite imagery

Choose **Satellite imagery** independently of vectors in **Admin → Settings → Map**. The map requests imagery when you select **Satellite**. At higher zoom the map enlarges the last available level. Gaps do not trigger a different provider. NASA GIBS in **Map details** is a separate dated scientific overlay.

For **operator**, use a Web Mercator XYZ WebP dataset that you control and may serve publicly with a plain-text credit. Put files at `infra/docker/data/imagery/<id>/<z>/<x>/<y>.webp` on the host. Use a new immutable ID for every release, with lowercase letters, digits and hyphens. Allow the API user to read the files without symlinks. Set the following in `infra/docker/.env`, replacing the example values with your dataset ID, exact credit, limits in west/south/east/north order, tile size (256 or 512) and highest available zoom (0–22).

```dotenv
OPERATOR_IMAGERY='{"id":"survey-v1","credit":"© Example Survey Office","bounds":[5,47,16,56],"tileSize":512,"maxZoom":13}'
BASEMAP_IMAGERY=operator
```

Run `openmapx services start api`. Reload and inspect `/api/map-config` for `imagery.available` and `imagery.endpoint`. Select **Satellite** inside the bounds and check the credit. If no image appears, check the dataset ID, XYZ row direction, mount permissions and coverage. To disable imagery set `BASEMAP_IMAGERY=off`, restart the API and reload. Local datasets remain on disk.

For **MapTiler**, verify that your written agreement covers forwarding satellite tiles through this public API, map display with labels, navigation, supported clients and any exports you permit. Configure the server key, select **MapTiler** under **Satellite imagery** and confirm **Written approval for the MapTiler satellite proxy** only for an authorized account. Save, then approve `maptiler-satellite` under **System settings → Approved source IDs**. New credentials require a fresh approval. The key stays on the server. Requests count toward your quota. The proxy uses no shared cache. **Local queries only** suspends MapTiler. Previously cached third-party content on older clients or downstream caches may require separate removal. Update clients and clear old proxy entries before resuming service.

## Offline packages

[Offline maps](../features/offline-maps.md) require local glyphs and either `tiles.mbtiles` or the active worldwide PMTiles archive. Packages contain checksummed vector data, fonts, coverage and attribution. They omit terrain, street detail and forests. Existing downloads keep their original data after a server rebuild. Prepare and download the area again to refresh it.

The server stores up to 32 prepared packages or 20 GB. When it needs room, it deletes the oldest ones that nobody requested in the last 24 hours. Areas already on a device stay there. Change the limits with `OFFLINE_PACKAGE_MAX_COUNT` and `OFFLINE_PACKAGE_MAX_TOTAL_BYTES` in `infra/docker/.env`.

## Martin overlays

Martin serves traffic-flow tiles from PostGIS independently of the base map. You need a flow provider such as [OpenConditions](../administration/community-extensions.md#example-openconditions) to get traffic data.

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
