# WebView storage qualification

Record WebView cache and session behavior separately from native navigation
storage. The built-in map must start without a cached web page.

A pass on one WebView build says nothing about another, so record versions.

```
Date:
iOS simulator (version / device):
Android emulator (API level / device):
App version / build:
Web build id (from the handshake):
```

## Remove a server and clear website data

Repeat on a **physical Pixel** and a **physical iPhone**. Record the model, OS, WebView version and build IDs. Simulator and emulator storage behavior can differ. Use test accounts and disposable data.

- [ ] Add two servers on unrelated domains. Sign in, set distinct storage markers and check cookies, local storage, IndexedDB and caches. Confirm switching preserves them. The default server has no **Remove server** action.
- [ ] On an added server, start guidance. Choose **Remove server**, check the origin and warning, then cancel. Confirm removal on a second attempt. Expect refusal and uninterrupted guidance. End the trip and resolve pending shares.
- [ ] Remove the selected server. Check that the default opens and stays selected after restart. Inspect SQLite for stale alerts, replies, stop acknowledgements and car destinations. Re-add the server and check for surviving cookies and markers before signing in. Check that the unrelated server retained its data.
- [ ] Remove an unselected server. Check the selection and current trip stay intact. On the Pixel, check root and API cookies and record any surviving WebView storage by type. On the iPhone, repeat with sibling hosts under one registrable domain and record any shared loss. Check for cookies restored on relaunch.
- [ ] In a debug build, choose **Servers** → **Clear all website data**. Cancel first, then confirm. Verify a fresh map load, cleared sessions and storage on both servers, and an unchanged server list and native trip. Check any native downloads separately from WebView caches. Verify the action is absent in release builds.

## Ordinary warm storage

- [ ] Load the app online. Confirm the map, search and saved places work.
- [ ] Pan and search, then restart the app while still online. Confirm it loads
      and record cache behavior; a fresh network fetch is not a failure.
- [ ] Restart the app with all networking disabled. Expect the built-in map and native recovery controls even without a cached shell.
- [ ] Install an updated local Release build over the previous one. Confirm the
      app loads and that no stale shell is served indefinitely.
- [ ] Clear website data through the OS. Confirm the app recovers on next launch
      rather than needing a reinstall.

## What is stored, inspected separately

Each of these is a different mechanism with different eviction behaviour, so
check them one at a time rather than as "storage".

- [ ] **Service worker Cache Storage.** Record which entries exist after a warm
      load.
- [ ] **IndexedDB.** Record the databases present. Confirm there is no browser
      navigation session record while running inside the shell; the shell owns
      the durable session, and a second one would disagree with it after a crash.
- [ ] **Auth cookie.** Confirm a signed-in session persists across an app
      restart, and that no cookie is copied into native navigation storage or diagnostics.
- [ ] **OPFS.** Record whether it is used at all and by what.

## Storage pressure

- [ ] Where the platform supports it, create storage pressure and re-launch.
      Confirm the app degrades to an honest offline or loading state and never
      to a partially-rendered UI claiming data it does not have.
- [ ] Confirm an active native session survives the eviction untouched.

## The captured-route offline contract

This is the part that must hold. Run it for ground and for transit.

### Ground

- [ ] Start a deterministic ground session online.
- [ ] Disable all networking.
- [ ] Feed the fixture's maneuver and stop positions.
- [ ] Confirm progress advances, cues are spoken, and the position follows the
      captured route.
- [ ] Confirm a failed/offline reroute retains the captured route and reports the
      limitation without inventing a replacement.
- [ ] Kill the WebView renderer. Confirm guidance continues.
- [ ] Return to the app. Confirm the UI rehydrates from a native full snapshot,
      not from anything the browser had cached.

### Transit

- [ ] Start a deterministic transit session online, with captures present.
- [ ] Disable all networking.
- [ ] Confirm the leg, stop countdown and get-off alert all work from the
      capture.
- [ ] Confirm a live refresh and a replan are both refused offline, and that the
      UI says the times are scheduled rather than live.
- [ ] Confirm a leg whose capture was missing degrades to schedule times and
      says so, without inventing intermediate stops.

### Cold start and renderer loss on a physical Pixel and iPhone

With a downloaded area, the Android app opens its copy of OpenMapX instead of the built-in map. For each check of the built-in map on the Pixel, enable airplane mode first and then choose **Servers** → **Clear all website data**, which removes the copy. With a connection, the app would save it again.

- [ ] On the Pixel, download an area and wait until **Offline maps** says that you can also search your areas. Enable airplane mode, terminate the app and reopen it. Expect the full map on the downloaded area. Search a street and a place whose name the map shows, pan, zoom and switch the theme. Repeat during a trip and check the instruction, position and **End navigation**. Turn the connection on, reopen the app and check that you are still signed in.
- [ ] Download two areas with distinct labels on server A. On server B, download a different area. Enable airplane mode and disable Wi-Fi. In the debug app choose **Servers** → **Clear all website data**. Do not clear the app’s OS storage. Terminate the app and reopen it. Check each server’s area picker, labels, icons, attribution, pan and zoom in both themes. Repeat without any downloads and with a damaged archive. Expect an explanation and **Try again**.
- [ ] With networking disabled, open **Credits**. Check the notices for both usable areas, the route drawn on the map and the current instruction. Move to a step from a different source. Verify the open dialog updates, the route keeps its own notices and switching servers removes the previous server’s credits.
- [ ] With two downloaded areas, change a byte in the first archive without changing its size. Start offline and check that the damaged area disappears, the map moves to the usable area and the missing coverage warning follows the map center. Pan back and zoom. Confirm the bridge verifies the failed archive only once and sends no record updates.
- [ ] Open a transit trip before the first location fix. Check that the phone waits for GPS, stays on the downloaded area and shows no rider marker or **Recenter** control. Deliver a fix and check the position, leg and **Recenter**.
- [ ] Start a trip online. Disable networking and verify the live hosted page stays open. Reload with no service worker, then repeat with a warmed service worker where supported, without a downloaded area. Verify the cached `/offline` response at the original URL opens the same built-in map. Check the current instruction, position, **Recenter**, **Offline options** and **End navigation**.
- [ ] During a trip, return a same-origin login page or a cached fallback without the marker. Verify **End navigation** remains usable even after loading finishes. Restore the hosted map and check that its controls take over only after the handshake.
- [ ] Kill only the WebView renderer in both modes (WebContent on iOS, WebView renderer on Android). Check the new document negotiates a fresh channel, native speech and tracking continue once, the trip revision catches up and End remains reachable. Repeat while locked and after backgrounding. In a fresh run, kill the renderer three times in succession. Verify two automatic restarts, then a stable screen with **Try again** and **End navigation**. Retry and check that automatic recovery works again.
- [ ] Terminate the app so tracking stops. Relaunch offline with an eligible trip. Verify no tracking starts before **Resume**. Resume, restore connectivity and check that only **Try again** returns to the hosted map. Check the same session and current position with one location stream and one voice. Repeat and choose **End navigation** offline. Verify tracking, audio and alerts stop and the trip stays ended after reconnecting.

## Native offline archive store (physical Pixel and iPhone)

Run these checks on both a physical Pixel (Android) and a physical iPhone (iOS) with a real prepared offline area package.

- [ ] **Download and bridge throughput.** Download a real offline package (around 20 to 50 MiB, multi-zoom city area) on the phone. Record total download time, finalize SHA-256 duration, tile-read latency, and map pan/zoom render frame times (p50/p95 frame time or frame-drop count via platform GPU/frame profiler) while offline. Flag if base64 bridge reads cause visible jank or missed frames (which determines whether a native request handler is needed).
- [ ] **Survival of "Clear all website data".** With a ready offline package downloaded, clear WebView website data (on iOS via OS/WebKit website-data removal; on Android via the in-app website-data clear action so app-private files are not wiped by Android’s OS storage clear). Reload the app, open **Offline maps**, and confirm the package remains ready and renders offline with labels (glyphs loaded from native storage, not Cache Storage).
- [ ] **Survival of in-place reinstall / upgrade.** Install a rebuilt app binary over the existing install (without uninstalling). Launch the app and confirm downloaded packages and glyphs remain listed and render offline, and verify the offline directory stays excluded from iCloud/Android backup.
- [ ] **Truncated and bit-flipped exclusion.**
  - Truncate a finalized `.pmtiles` file on disk (or corrupt bytes before finalize) and relaunch / open **Offline maps** and the map view. Confirm verification fails at finalize or open, the corrupt package is excluded from map rendering, and the **Offline maps** list displays the error message so the user can re-download.
  - Flip a single byte inside a finalized `.pmtiles` file on disk (keeping exact byte length unchanged) and open the package on the map or preview. Confirm native SHA-256 verification catches the bit-flip at open, excludes the package, removes the corrupt ready file, and shows the error state in **Offline maps**.
- [ ] **Per-server isolation.** Download an area on server A, switch to server B, and confirm server B lists no areas from A and cannot read A’s archives or glyphs.

## Pending volunteer-beta cases

- [ ] **Real OS suspension.** A simulator does not suspend or terminate an app
      the way a device under memory pressure does, so "survives backgrounding"
      cannot be established here.
- [ ] **Locked-screen alert delivery.** Whether the get-off alert actually wakes
      somebody depends on Focus modes, notification settings, and vendor power
      management that virtual devices do not model.
- [ ] **Vendor battery optimisation.** Several Android OEMs terminate background
      services far more aggressively than AOSP. Only affected hardware shows it.
- [ ] **Long-run cache eviction.** Whether the service-worker cache survives days
      of ordinary phone use is not something a fresh emulator can answer.
