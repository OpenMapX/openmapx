---
title: Offline map packages and route snapshots
description: Offline preparation, archive validation, storage, rendering, search, and route-snapshot contracts.
---

# Offline map packages and route snapshots

Offline packages retain selected OpenMapX map coverage, can be searched by name and address, and support continuation of a ground route planned online. For the user workflow and limits, see [Offline maps and navigation](../features/offline-maps.md).

## What a package contains

The data-manager extracts an immutable PMTiles archive from the deployment's local OpenMapTiles data, either a regional MBTiles file or the active worldwide OpenFreeMap PMTiles archive. The browser also pins the versioned glyph PBFs required by the configured OpenMapX light and dark styles.

Preparing a new area and checking its preparation status require a signed-in OpenMapX session. Already-downloaded areas remain visible, removable, and usable on the device after sign-out. Capability discovery, immutable manifests, glyphs, and content-addressed archive downloads remain public so an issued download URL can finish without exposing account metadata.

Preparation is limited to two authenticated requests in any rolling ten-minute window, including duplicate or rejected requests. A deployment also keeps an independent conservative IP limit. Data-manager permits at most one running and two queued requests per opaque account principal, and retains at most five artifact references totaling 5 GiB of logical bytes. Shared physical archives are charged at their full size to each retaining principal. A deployment stores 32 packages or 20 GB by default. When that is full, data-manager deletes the oldest packages that nobody requested in the last 24 hours. Devices keep their own copies, and an unfinished download prepares its area again. A `429` response includes a bounded `Retry-After` value; wait that many seconds before retrying. Signing out closes and aborts a pending preparation UI, while a later sign-in may resume only jobs owned by that same derived principal.

Packages do **not** contain another style bundle, sprite bundle, or copied layer definitions. In a hosted page, online and offline rendering both load the web app's configured OpenMapX style and sprites. Going offline rewrites only:

- the `openmaptiles` vector source to a local `pmtiles://` URL; and
- the glyph template to the package's immutable glyph cache.

This means colors, expressions, layer order, icons, language handling, theme switches, and environment-selected OpenMapX presentation stay identical. A deployment using MapTiler's complete hosted style cannot prepare OpenMapX offline packages; select the `openmapx` provider first.

The schema-2 manifest records coverage, zooms, tile schema, source and glyph versions, attribution, byte length, SHA-256, and immutable ETag. Package IDs are content-addressed from the canonical request and every input embedded in the archive, including attribution.

The browser adapter validates capability and preparation/job replies with the shared data-manager wire schemas before exposing them to offline settings. A malformed reply raises `OfflinePackageApiError` with code `INVALID_RESPONSE`; validation errors omit response contents. When data-manager is down the public proxy answers HTTP 502 with `{ error, code: "SOURCE_UNAVAILABLE" }`, and the adapter reports that as an unavailable capability rather than a failure. Other failed replies use the API error envelope: the adapter takes the error's code from `code` and its text from `error`. Archive bodies stay streamed by the download transport, with Range/If-Range and cancellation preserved.

## Download and storage guarantees

Archive downloads support byte ranges and resume only when the server accepts the exact verified prefix and immutable ETag. Before a package becomes ready, the browser verifies:

- declared byte length and SHA-256;
- the PMTiles v3 header, compression, MVT type, section ranges, bounds, zooms, directory structure, and metadata; and
- the configured style, sprite, and required glyph assets.

Metadata lives in IndexedDB. Archives use the Origin Private File System when available; the IndexedDB Blob fallback reads finalized archives in bounded slices instead of loading the entire PMTiles file into memory. Missing ready archives are reconciled into a resumable error state rather than advertised to the map.

In the installed app, `createOfflinePackageStorage()` uses a bridge-backed native store (`openmapx-offline-archive`) instead of IndexedDB, OPFS and Cache Storage. Each [server](./mobile-architecture.md#instances) gets its own directory under app-private native storage excluded from cloud backup, keyed by its exact origin so one server can never list or read another’s downloads. Foreground downloads still flow through `packageDownload.ts`, writing 24 KiB chunks over `archive.*` bridge commands. Native code computes SHA-256 and checks the declared byte length at finalize and on open; the web reader checks PMTiles headers and directories over ranged reads. Truncated or bit-flipped archives fail verification, are excluded from the resolver and appear in an error state for re-download. Glyphs and script font faces are stored in the same native directory and served to MapLibre over the `pmtiles://` protocol so downloads survive clearing website data even without App-Bound Domains or a service worker.

For a [phone cold start](./mobile-architecture.md#offline-behavior), Metro bundles the web renderer, its worker, both OpenMapX styles, sprites and local fonts into a single HTML document. Run `pnpm -C apps/mobile build:offline` to regenerate the asset separately. The entry uses the same package resolver and `pmtiles://` protocol as the hosted page. It reports damaged downloads without writing package records. Open **Offline maps** when connected to check and replace them.

Where supported, the service worker installs a credential-free offline entry page, both bundled styles, and required sprites as one app-shell generation. Navigation responses, including the home page, are never stored: documents are network-only and an offline failure may resolve only to that distinct `/offline` cache key or, for the home page's own address, to the [copy of the app](#copy-of-the-app). The same applies to the data a page loads when someone follows a link inside the app. The worker stores only the kinds of files `sw.ts` names; it leaves every other request to the browser. The entry page is a small document that loads nothing else, so it never starts the app at an address whose content is missing. It uses the browser's language because the worker requests it without cookies. This prevents account, role, reset-token, and callback state from crossing a browser-session boundary through Cache Storage.

### Copy of the app

While a browser has ready areas, `OfflineAppRequest` has the service worker keep what the map needs to open without a connection (`offlineApp.ts`): the home page and every script, style and font of the build, which `build-sw.mjs` lists in the worker. The worker requests the page without cookies and in the language of the open page, so the copy holds nothing of an account, and stores it under a key that is no address of the app. It keeps one copy, completes a new one before it removes the old one, and renews it for a new build, another language or after a day, because the page carries the operator's map settings. It takes no page of another build than its own. The worker answers every request with whether a copy exists, and **Offline maps** shows that (`offlineAppRequest.ts`).

Only the home page opens from the copy. Its map starts at the closest downloaded area unless the view it would open on lies in one (`offlineStartArea`). Other addresses need content it does not have and get the offline page, which then links to the map. In the Android app, whose WebView has service workers, the same copy opens and reads the areas over the bridge. The iPhone app's WebView has none, so that app opens its built-in map, as does the Android app without a copy.

PMTiles bytes never enter Cache Storage: the page-side protocol reads them directly. In browsers, glyphs use a separate cache keyed by their content version and are removed only after the last package using that version is deleted. Glyph cache keys use the manifest's stable API path; `NEXT_PUBLIC_API_URL` only selects where missing glyphs are downloaded from, so moving the API origin does not strand installed assets. Cache Storage is required for readiness in browsers; in the installed phone shell, glyphs and script fonts use the native archive store instead. A package is not advertised as ready if its glyphs cannot be retained durably.

The installed app discovers packages by the stable ID in each regular record, archive or partial filename. A newer manifest, unreadable metadata or a missing record with remaining bytes reserves its ID and contributes to storage usage. The bridge exposes only the ID, state and measured archive sizes for such entries. They cannot supply map coverage or be overwritten by a retry. The native store checks that the files still match the app’s inspection before a write or confirmed removal. Each server can list up to 256 packages. An overflow fails the list explicitly and leaves the files intact.

### Optional recent-data caches

`recentMapDataCache.ts` controls the [recent map data](../features/offline-maps.md#recent-map-data) opt-in independently of PMTiles preparation. The worker applies it to 3D landmark cells and models, whose request paths can reveal viewed areas. The page requests both with `cache: "no-store"`, so the browser's own cache never holds a copy that the setting cannot clear. No provider query roots currently qualify for persistence.

Turning the preference off clears the landmark response caches, earlier provider response caches and the persisted query cache. Prepared PMTiles packages, [search history](../features/search.md#clear-recent-searches) and [offline saved places](../features/saved-places.md#lists-and-labels) have separate controls.

## Rendering one or many areas

All compatible ready areas are exposed as one MapLibre vector source and reuse the configured layer list once. The local protocol tries the ordered package set for each requested tile. This avoids duplicated fills and labels in overlaps and lets adjacent packages appear without swapping the whole style at each boundary. More specific coverage wins point selection; equally sized overlaps prefer the newer generated package.

A local archive is compatible when it uses the OpenMapTiles tile schema the bundled OpenMapX style expects. Dataset refreshes do not make already verified tiles structurally unreadable. Corrupt or missing archives are excluded and can be downloaded again from Settings.

## Offline search

Offline search reads the ready archives. Packages contain no search index, so every downloaded area can be searched, including areas in the installed app. The code is in `apps/web/src/lib/offlineSearch/`.

- **Names:** `tileNames.ts` extracts the features of the OpenMapTiles name layers from the most detailed tiles, up to zoom 14. A result keeps the OpenStreetMap ID that Planetiler encodes in the feature ID. Streets have none that covers all their pieces and are identified by their position. A name that exists only in the local script (`name:nonlatin`) is kept as well. The number of languages that name a place gives its `fame` for ranking.
- **Index:** `nameIndex.ts` stores the names in blocks of 16 × 16 tiles as searchable lines under the `openmapx:offline:search-index:` prefix in the key-value IndexedDB. The settlements of a block have a record of their own, because every search needs those of all blocks, but the other names only of the blocks around the map. The index is a cache: a missing record, or one with another `INDEX_VERSION`, is built from the archive again. Raise the version when the stored form or `matchKey` changes.
- **Removal:** delete an area's names with `deleteStoredNames` and then the package, both under its `withOfflinePackageLock`. Names are stored under the same lock, only while the package record is ready, so they do not outlive their area in any tab. While a download or removal holds the lock, the names are used but not stored. A browser without Web Locks has the lock only within one tab; opening the index deletes names whose area is gone. A search looks the packages up in storage before it starts and again before it answers, and starts over when one is gone. The search bar repeats its search when the window gets the focus or is shown again, and on `OFFLINE_PACKAGE_CHANGED_EVENT`.
- **Matching:** `searchNames.ts` finds names whose words start with the words typed, folded with `matchKey`, and ranks them with the same `suggestionScore` as the server. A word that is not in the name has to name a settlement nearby. Settlements are found in every area. Other names are read from up to 32 parts of the map, closest to the visible map or a named settlement first. A part that several areas cover counts once, and `sameSuggestion` removes duplicates as it does online. A row credits the areas that supplied it and its town. `fieldContributors` keeps the two apart.
- **House numbers:** tiles list house numbers without their street. `findTileHouse` takes the closest house with that number, unless it stands clearly closer to another named street. A wrong address is worse than none, so an ambiguous house is left out and the street is offered. Where areas overlap, the one the map shows is asked first, then the others until one has the house. The number has to match as typed: `12/3` and `12-3` do not find house 12 or 3. Tiles do not name the country either, so the language of the street's name decides the order: the number comes first for English and French names, otherwise last.
- **Categories:** `categoryPlaces.ts` reads the places of a category from the tiles at each search, because a category needs only the few tiles around the middle of the visible map. It applies `CATEGORY_FILTERS`, as the server does, to the `class` and `subclass` of the `poi` layer. The tiles have no other tags, so filters that need one match nothing. `NOT_ON_MAPS` names the categories of which OpenMapTiles has no places. Add a category there when none of its filters can match. `osmValues.place` in the locale files names the kinds of places. A kind without an entry is shown as its tag, so add one when that does not read well in English or German.

The search bar uses these results while the browser reports no connection. It also uses them when a search request cannot reach the server and at least one area is ready. In that case it keeps sending the typed text to the server, to notice when the server answers again. The downloaded results stay until the server has answered the current text. An answer that is `partial` and empty does not count, because the sources that failed can have results. Clearing or closing the search ends this state, and the next search asks the server first. The downloaded results credit the sources in the package manifest.

`useExploreResultsAnywhere` does the same for a category and shares the state between the list, the pins and the filters. With a connection it shows the server's failure when this device cannot stand in, because the user can try again. An error that is an answer, such as a view that is too large, also ends the state.

Enter never starts a server search in this state. `decideOfflineEnter` decides whether it opens a result, in the search bar and for a trip stop on a phone. The result has to be a clear match, and every area must have been read and searched for the text. An address also needs a `searchMatch`, which `searchNames.ts` sets only when the text is the whole street name and the number, in either order, with nothing else than the names of the district and town that the maps have there. A postcode, a second number or a separator at the end is something else. In all other cases Enter highlights the first result. For a trip stop it first waits until the areas have been read.

## Offline navigation

In a browser, OpenMapX can continue a trip that was planned online. `tripCheckpoint.ts` stores the [trip session](./mobile-architecture.md#the-trip-session) with the starting account ID (or `null` for signed out): the route or itinerary, the options, the progress and the last position. Matching the route with the downloaded packages checks complete line segments, including a segment that crosses a package even when neither endpoint lies inside it.

After reload, wait for the session lookup before offering to resume. Discard a stored trip with a missing or mismatched owner. Going on with it always requires confirmation. Coverage is computed from currently ready packages, so an area downloaded after the last checkpoint is recognized and a deleted area is not reported as present. While offline:

- existing geometry, maneuvers, progress, voice guidance, and the last known route remain available;
- reroute, faster-route, incident, traffic-signal, and alert requests are suppressed; and
- the UI distinguishes a covered map from route-line-only continuation.

After reconnection the session plans a new route only if the traveler is still off the route. Stored trips expire after 24 hours and hold no history of positions.

Planning a new route, arbitrary rerouting, live traffic, live transit, and network-backed overlays are not offline capabilities.

## Source and attribution boundary

Offline preparation uses local vector tiles and glyphs. It never fetches a hosted style or packages a hosted dataset. Both sources credit OpenStreetMap and OpenMapTiles. Packages extracted from the [local worldwide archive](../guides/map-tiles.md#host-a-worldwide-basemap) also credit OpenFreeMap. The package manifest keeps those credits when the online provider changes. World exports are limited to one million tile entries and the configured package size. A source change during extraction requires a fresh request.

The bundled offline map measures the full credits for the combined areas, route and current cue. It adds areas in installation order while the credits fit in one third of the screen and checks again on resize. An area that cannot fit stays downloaded. The area selector lists only the areas the map can show. Open **Credits** for the sources and licence details without a network connection.

See [Self-hosting map tiles](../guides/map-tiles.md) for the two source inputs and deployment variables.
