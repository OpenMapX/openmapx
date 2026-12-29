---
title: Offline map packages and route snapshots
description: Trace preparation limits, archive verification, local search and route recovery through the server, browser and phone app.
---

# Offline map packages and route snapshots

For [downloading and using an area](../features/offline-maps.md), start with the map guide. To diagnose a download, check [preparation limits](#preparation-and-delivery-limits), [archive verification](#download-and-storage-guarantees) and [offline startup](#copy-of-the-app) separately. A device can have valid tiles even if it cannot start the full app offline.

## What a package contains

Data Manager extracts an immutable PMTiles archive from [local OpenMapTiles data](../guides/map-tiles.md), either regional MBTiles or the active worldwide OpenFreeMap PMTiles archive. The content ID covers the canonical request and inputs including attribution. The schema-2 manifest records coverage, zooms, tile schema, source and glyph versions, credits, byte length, SHA-256 and ETag.

The hosted page uses the same OpenMapX styles, sprites and layers online and offline. Only the `openmaptiles` source and glyph template change to read local tiles and versioned fonts. The complete MapTiler hosted style does not support preparation.

### Preparation and delivery limits

`apps/api/src/routes/offline-packages.ts` requires sign-in for preparation and job status. It derives an opaque account identifier using the API's principal key. Requests for capabilities, immutable manifests, glyphs and archives are public. A download URL can keep working after sign-out. Local downloads also remain accessible.

| Stage                            | Default limits                                                                          |
| -------------------------------- | --------------------------------------------------------------------------------------- |
| Preparation                      | Two requests per account in a rolling ten minutes, plus a separate IP limit             |
| Jobs per account                 | One running and two queued                                                              |
| Retention per account            | Five references totalling 5 GiB. A shared archive counts in full for each account       |
| Data Manager storage             | 2 GB per package, 32 packages and 20 GB total                                           |
| Archive delivery per API process | 4 GB per network in ten minutes, four simultaneous transfers per network and 16 overall |

Preparation consumes quota before validating the request, including duplicates. Sign-out closes the preparation UI. Only the same account identifier can resume its jobs. For HTTP 429 or a delivery capacity error (503), wait the number of seconds in `Retry-After`.

For disk errors, check `ensureCapacity` in `services/data-manager/src/offline-packages/generator.ts`. It budgets for a full new package and checks for twice the maximum package size plus a free-space reserve (5 GB free with defaults). Cleanup considers unreferenced packages first, then stale references after the job retention interval (24 hours by default). Active downloads are protected. A device keeps its finished copy. If the server copy is gone, prepare the area again.

### Diagnose an API failure

- **Preparation unavailable.** Check the API principal key and shared Redis quota store. Check Data Manager if `GET /api/offline/packages/capability` returns 502 with `SOURCE_UNAVAILABLE`. The client treats this as an unavailable capability.
- **Invalid reply.** `packageApi.ts` checks capability, preparation and job replies against the shared Data Manager schemas. `INVALID_RESPONSE` omits the body. For API failures, read `code` and `error`.
- **Archive mismatch.** The API checks the requested range with a HEAD request before reserving bytes. The GET must agree on status, length, range and ETag. Preserve `Range`, `If-Range` and cancellation through a proxy.

## Download and storage guarantees

`apps/web/src/lib/offlineAreas/packageDownload.ts` resumes from a verified prefix only if the range starts there and the immutable ETag matches. Before exposing a package, verify byte length and SHA-256, the PMTiles v3 header and compression, MVT type, section ranges, bounds, zooms, directories, metadata and required style assets. Exclude damaged or missing data from the map and report the error in **Offline maps**.

### Browser

Metadata lives in IndexedDB. Archives use the Origin Private File System where available. The IndexedDB Blob fallback reads finalized files in bounded slices. PMTiles bytes go directly to the page's `pmtiles://` reader and never enter Cache Storage.

Browser readiness requires durable glyphs in Cache Storage. Cache them by content version and stable manifest API path. Use `NEXT_PUBLIC_API_URL` only to download missing glyphs, so changing the API origin leaves installed fonts usable. Delete a version after its last package is removed.

### Installed app

`createOfflinePackageStorage()` selects the `openmapx-offline-archive` Expo module. Each [server](./mobile-architecture.md#instances) has a directory keyed by the SHA-256 of its exact origin. On iOS use `<documents>/offline/<instance-key>/` with backup exclusion, on Android `<noBackupFilesDir>/offline/<instance-key>/`. Package records, archives, glyphs and script fonts survive clearing website data.

Foreground downloads send 24 KiB binary chunks encoded as base64 through `archive.*`. Native code checks length and SHA-256 at finalization and on open. The web reader validates PMTiles over range reads and serves native fonts and tiles via `pmtiles://`.

A newer manifest, unreadable record or orphaned archive or partial file reserves its ID. Expose only the ID, state and measured sizes. Keep these files in storage totals and out of rendering. Recheck the inspected files before writing or confirming removal. A retry cannot overwrite an unreadable entry. Above 256 packages per server, listing fails without deleting files.

### Copy of the app

The service worker handles navigation and in-app page data over the network. Never cache personalized responses, reset tokens or callbacks. For an offline navigation, the worker can return one of two documents.

- **Home page.** With ready areas, `OfflineAppRequest` asks `offlineApp.ts` to save a fresh, cookie-free home page in the active language, plus the build's scripts, styles and fonts listed by `build-sw.mjs`. The worker stores the page last under a separate cache key. It checks the build, replaces an old copy only after completion and refreshes on build or language change or after a day. `offlineStartArea` selects the closest area if the opening view is outside coverage.
- **Other URLs or no saved copy.** The credential-free `/offline` document links to the map and loads no additional resources. The worker installs it with both styles and required sprites. Keep cacheable request types explicit in `sw.ts`.

Android can load the saved home page and access archives over the bridge. On iOS, or if Android cannot use that copy, the [native shell opens its built-in map](./mobile-architecture.md#offline-behavior). Metro bundles the renderer, worker, styles, sprites and fonts as one document. Rebuild with `pnpm -C apps/mobile build:offline` from the repository root. The built-in reader reports damaged downloads without modifying records.

### Optional recent-data caches

`recentMapDataCache.ts` controls [recent 3D landmark cells and models](../features/offline-maps.md#recent-map-data). Paths can reveal viewed areas. Fetch with `cache: "no-store"` to avoid leaving an unmanaged HTTP cache copy. Disabling the preference clears landmark, earlier provider and persisted query caches. No provider query roots currently qualify for persistence.

Downloaded areas, [search history](../features/search.md#clear-recent-searches) and [offline saved places](../features/saved-places.md#lists-and-labels) have separate controls.

## Rendering one or many areas

Expose compatible ready packages through a single MapLibre vector source. For each tile, try the ordered packages without duplicating layers or labels. Point selection prefers more specific coverage, then newer generation time for equal areas. Check the OpenMapTiles schema expected by the bundled style. A dataset refresh alone leaves verified local tiles usable.

## Offline search

The full map builds a local index from ready archives. Packages need no server-side search index. Work in `apps/web/src/lib/offlineSearch/`.

### Index and deletion

`tileNames.ts` extracts names up to zoom 14. Preserve `name:nonlatin` and Planetiler's encoded OpenStreetMap IDs. Identify street segments by position. The number of naming languages supplies the `fame` signal.

`nameIndex.ts` caches blocks of 16 × 16 tiles in IndexedDB under `openmapx:offline:search-index:`. Cache settlements separately so a query can cover every town without loading every street. Rebuild missing or incompatible blocks from the archive. Raise `INDEX_VERSION` when the stored format or `matchKey` changes.

Under `withOfflinePackageLock`, call `deleteStoredNames` before deleting the package. Store names only for ready packages under the same lock. While busy, use the names without persisting them. Without Web Locks, coordination covers one tab. Opening the index clears orphaned names.

Recheck packages before returning results and restart if one disappeared. Repeat the query on focus, visibility changes and `OFFLINE_PACKAGE_CHANGED_EVENT`.

### Matching and credits

`searchNames.ts` uses folded word prefixes, `suggestionScore` and `sameSuggestion`. Extra words must match nearby settlements. Search up to 32 distinct blocks for other names, starting near the map or named town. Preserve separate contributors for the result and town in `fieldContributors`.

`findTileHouse` checks the exact house number, including separators. Tiles lack a street association. Prefer the nearest candidate unless a different street is clearly closer. Return the street when ambiguous. Search the visible package first in overlaps. The street name's language determines number order because country data is absent.

`categoryPlaces.ts` applies `CATEGORY_FILTERS` to the `poi` layer's `class` and `subclass` within 8 km of the view centre. Other tags cannot match. Maintain `NOT_ON_MAPS` for categories with no matching filter and `osmValues.place` for readable labels.

### Switch between local and online results

Search locally when disconnected, or when the server is unreachable and a package is ready. In the latter case the client continues sending queries. Keep local results until the current query gets an answer. An empty partial response is inconclusive. Closing or clearing search resets the fallback. Credit the package sources.

`useExploreResultsAnywhere` shares category state between list, pins and filters. Surface an online failure if local data cannot cover it. A definitive error such as an oversized view ends fallback.

`decideOfflineEnter` never requests a server search. Open a clear match only when every area has been searched. An address also needs `searchMatch` for the full street name and number, optionally district and town. Postcodes, extra numbers and trailing separators prevent it. Otherwise highlight the first result. On a phone, a trip stop waits for indexing first.

## Offline navigation

`tripCheckpoint.ts` stores one browser [trip session](./mobile-architecture.md#the-trip-session) with owner ID (or `null` when signed out), route or itinerary, options, progress and last position. It keeps no position history. Trips expire after 24 hours. Wait for account resolution after reload. Discard missing or mismatched ownership and require confirmation to resume.

Test coverage against the current ready packages, including line segments crossing an area with both ends outside. Show whether guidance has map coverage or just the route line. Ground guidance can advance with fixes and speak turns. Suppress rerouting, faster routes, incident, signal and alert requests offline. On reconnection, reroute if the traveler is still off course.

## Source and attribution boundary

Use local vector tiles and glyphs only. Retain OpenStreetMap and OpenMapTiles credits in the manifest even if the online provider changes. Credit OpenFreeMap too for [worldwide extracts](../guides/map-tiles.md#host-a-worldwide-basemap). These exports allow up to one million tile entries within the package size limit. Request again if the source changes during extraction.

The built-in map adds areas in installation order while the combined area, route and current cue credits fit in one third of the screen. Recheck on resize. Omitted areas stay downloaded but leave the selector. **Credits** shows sources and licences offline.
