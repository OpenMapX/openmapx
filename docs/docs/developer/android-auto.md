---
title: "Test Android Auto"
description: "Check projected navigation templates, car session ownership and the Desktop Head Unit workflow."
---

# Test Android Auto

This implementation covers phone-projected Android Auto ground navigation. Do not claim real head-unit support or store availability from source or emulator tests. Android Automotive OS and CarPlay are outside this implementation.

## Templates and the map surface

Follow [Google's car app quality rules](https://developer.android.com/docs/quality-guidelines/car-app-quality). Draw map content on the surface and put directions, lanes and arrival estimates in the template. The phone and car share one active navigation session. The car owns a dedicated `/car` map WebView. Keep it restricted to the [selected server](./mobile-architecture.md#instances), fixed layers and validated messages. Use native templates for actions and keep the map clear of system controls and insets.

## One navigation authority

The relevant owners are:

| Source                                               | Responsibility                                                                                 |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `apps/mobile/modules/openmapx-android-auto`          | Car service/session, templates, surface, command mailbox, trip mapping and notifications       |
| `apps/mobile/src/car`                                | Runtime composition, commands, route planning, committed snapshot publication and debug replay |
| `apps/web/src/app/car`                               | Passive map rendering and snapshot reconciliation                                              |
| `packages/core/src/navigation/carSurfaceProtocol.ts` | Versioned surface message schemas and bounds                                                   |
| `packages/core/src/navigation/mobileProtocol.ts`     | Phone bridge, including optional destinations capability                                       |
| `apps/mobile/plugins/carConfigTransforms.ts`         | Permissions and phone Activity navigation-intent filters                                       |

`CarRuntimeService` starts the registered `OpenMapXCarRuntime` headless task through React Native's `HeadlessJsTaskService`. It uses the application's existing `ReactHost` in the same Android process, without a second Hermes engine or phone WebView. `carRuntime.ts` reuses the registered foreground coordinator when present; otherwise it composes its own with `createInvisibleNavigation`, the factory the headless location task also uses, over the shared coordinator core and the same device ports, including reroute and audio. It disposes that car composition on phone takeover or detach.

Phone commands, car commands and location batches enter the shared executor and SQLite repository. Kotlin and the car page do not run another navigation engine. Every commit is shown on the phone page and on the car separately, so a failure on one does not hold up the other. Car attach, immediate changes and route changes publish full snapshots. Ordinary progress omits geometry and is coalesced to one update per second; lower revisions are dropped. Terminal publication reads the durable acknowledgment and clears the car projection. The car page uses the phone snapshot reducer/store path; a gap requests a full snapshot through `car-error: snapshot-gap` and native `attach`. Rendering snapshots never replay speech cues.

The native mailbox retains commands until JS acknowledgment and starts empty for each new car session, so an earlier session's detach or stop never reaches the next one; JS also ignores a detach that arrives once a new session is connected. The template has no Stop action of its own: Android Auto draws an end-trip button on the arrival card and reports it, like a host takeover, through `NavigationManagerCallback.onStopNavigation`, which sends `stop:<session ID>` for the trip on the car screen. The runtime cancels pending car planning and replay and stops that trip, including its guidance effects. If another trip has taken its place by then, the new one continues. With no trip on the screen, `stop` cancels only the planning. Ordinary detach cancels car work and releases rendering/runtime resources without issuing `session.stop`; disconnect is distinct from host navigation takeover.

Renderer-process loss and style/WebGL failures trigger at most three delayed surface recreation attempts with fixed-code logging. Surface destruction releases the WebView, Presentation and display. Lock, reconnect and process recovery still need installed-device acceptance; the existence of recovery code is not proof of those outcomes.

### Destinations, planning and start policy

The phone page publishes `destinations.update` only after phone-bridge negotiation reports the optional `carDestinations` capability. The schema permits at most 20 recent coordinate-bearing selections and 50 saved places, IDs up to 128 characters, labels up to 160, finite WGS84 `[longitude, latitude]` coordinates, locale/units and captured routing/voice preferences. The destinations payload has a 64 KiB ceiling. Query-only recent searches are not given invented coordinates.

An unanswered session lookup leaves recent history and the car cache alone. While saved places are loading or unavailable, the page asks the shell to preserve destinations only when the last confirmed web account matches. The shell also checks the stored SQLite owner. A missing marker or a mismatch clears both lists while saved places are unavailable. Each update includes `preserveSaved`. The page records the owner only after the correlated `destinations.updated` reply confirms persistence and publication. Failed requests retry while current.

The shell stores one current instance and account in SQLite. New updates replace the row. Sign-out removes saved places and switches recent scope. On an owner change or an explicit clear, the shell immediately revokes replay and sends empty lists to the car, even during a previous SQLite write. Writes finish in order, but a superseded update cannot publish or confirm the old destinations. If replacement fails, reconnecting cannot replay the old row. After a process restart, the car starts empty until the phone page confirms ownership and the shell successfully publishes an update. An account change also clears native preview and results and cancels outstanding planning. The cache contains labels, coordinates and an account identifier. It depends on phone updates to learn of a session change.

The host list obeys its content limit. Search goes to the selected instance's public geocoding API with omitted credentials, a 350 ms debounce, cancellation, timeout and bounded results. Coordinate `geo:`/`google.navigation:` requests and address queries received by the car session enter this same planning/search flow; end-to-end external-intent delivery needs device verification.

Search results and route choices carry their own credits. The car cannot open a Credits dialog. Show the applicable wording and literal destinations in the row. If a credit needs interaction, an unsupported logo or more space than the host allows, show that result as unavailable. Keep each route's original index so the letters still match the map.

A static display needs a reviewed grant. The [OSM attribution guidelines](https://osmfoundation.org/wiki/Licence/Attribution_Guidelines#Attribution_text) allow the shorter OpenStreetMap credit. For the reviewed Valhalla route, keep the engine name and OpenStreetMap credit on one secondary line and the copyright address on the next. The [list template](<https://developer.android.com/reference/androidx/car/app/model/ListTemplate.Builder#build()>) allows two secondary lines. Measure both before offering the route. Show the speed limit only with the evidence for its winning road segment, live reading or step. A change of supplier requires a fresh snapshot even when the displayed number stays the same.

`CarRoutePlanner` obtains a fresh shell location fix with background permission and requests driving directions through `fetchDirections`, outside the coordinator queue. It rejects a missing fix, one older than 15 seconds or accuracy worse than 100 meters, builds validated ground navigation packages and keeps up to eight candidates. Preview rows show each candidate's duration and distance with a letter badge (A, B, C …); the map draws the same letter where that route departs furthest from the others, and the selected route above the alternatives. A row tap re-highlights its route (`select` command); Start sits in the template's action strip, because the host draws no action below a list there. The initial selection is candidate zero. Search requests pass the car's last fix rounded to about 1 km as `lat`/`lng`, so nearby places rank first, as on the phone. Start enters the shared executor with command-generation checks. Replacing an active trip requires confirmation bound to its session ID. Prepare the replacement in memory and recheck permissions before writing. Commit its activation and the old trip's stop together in SQLite. Loss of preview authority during the write rolls back both changes before the driver receives any commands.

**Car-only cold-start boundary:** a connected host and background location grant alone do not establish Android location foreground-service start eligibility. The current gate requires a foreground process (a focused phone Activity, or the car host showing OpenMapX, which Android reports as foreground importance) or an already-running location service, plus host authorization and the background grant. expo-location tracks foreground state from Activity events only, so the module marks it foreground while the car shows OpenMapX; Android then permits the location service start. Otherwise the car asks the user to finish setup on the phone. Each planning failure has its own car message: phone setup, location not yet available, no route, no connection, or unavailable. The car runtime does not fabricate phone visibility or present first-time permission prompts. General Activity-absent cold-start trip creation remains unqualified, even though runtime bootstrap and existing-trip attachment have code paths without an Activity.

### Notifications and audio

The turn-by-turn notification Android Auto requires (NF-3) is the trip's existing phone navigation card from the navigation-surfaces module, not a second notification. While a car is connected, the car module decorates that card through `NavigationSurfaceHooks` with a `CarAppExtender`: turn instruction, distance and the phone's turn glyph for the car rail; tapping it in the car opens OpenMapX on the car screen (`CarPendingIntent.getCarApp`). A new turn re-posts the card and alerts only while another app is on the car screen; while OpenMapX is shown, its routing card already presents it. Distances otherwise follow the card's own update cadence. Disconnecting re-posts the card without the extension. A card the user dismissed on the phone stays dismissed, so the car rail then shows no turn either; notification permission denial is respected the same way.

Speech uses the existing navigation audio ports. No second car TTS engine or forced Bluetooth SCO routing is introduced. Real vehicle focus, ducking, calls and speaker routing cannot be accepted from DHU alone.

## Car surface protocol

Every JSON message has `{ v: 1, type, ... }`. This is separate from the nested phone bridge's negotiated protocol. The page sends through `OpenMapXCar.postMessage(JSON.stringify(message))`; native replies through `JavaScriptReplyProxy`, delivered to `OpenMapXCar.onmessage`.

| Direction     | Type                 | Fields and meaning                                                                                                                |
| ------------- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Native → page | `car-hello`          | `locale: "en" \| "de"`, `units: "metric" \| "imperial"`, `dark: boolean`; after ready                                             |
| Native → page | `car-viewport`       | `width`, `height`, `stable` and `visible` edge insets `{top,right,bottom,left}`, `dark`; CSS pixels                               |
| Native → page | `car-snapshot`       | `message`: validated phone `snapshot.update` (full/progress) or `session.stopped` envelope                                        |
| Native → page | `car-preview`        | `planId`, `selected` index and bounded routes with coordinates and captured geometry suppliers. `{routes: []}` clears the preview |
| Native → page | `car-credit-probe`   | `documentGeneration`, `probeId`, `planId`, `selected` and `viewportRevision`                                                      |
| Page → native | `car-credit-status`  | Echo the probe with `creditRevision` and `fits`                                                                                   |
| Page → native | `car-credit-changed` | Echo the probe with `creditRevision` to request another measurement                                                               |
| Native → page | `car-camera`         | `action: "pan"` with `dx,dy`; `"zoom"` with `factor` and optional `x,y`; `"fling"` with `vx,vy`; `"recenter"`; or `"overview"`    |
| Native → page | `car-position`       | `lng`, `lat`, `accuracy`, optional `bearing`, `speedMps`; idle map position only                                                  |
| Page → native | `car-ready`          | Listener installed. `previewCredits: true` opts this document into attributed previews                                            |
| Page → native | `car-map-state`      | `following: boolean`; controls recenter visibility                                                                                |
| Page → native | `car-error`          | Bounded lowercase/hyphen/digit `code`; gap requests full state, style/WebGL loss requests recovery                                |

Send an empty preview to a page that did not opt in. Each selected route needs its own evidence. The host sends `car-credit-probe` with the document generation, probe ID, plan ID, selected index and viewport revision. The renderer returns `car-credit-status` for that request with its credit revision and fit decision. The renderer invalidates an earlier decision with a matching `car-credit-status` carrying `fits: false` before remeasuring. On `car-credit-changed` request a new probe. Check again after confirmation before starting or replacing a trip. A failed or expired check prevents the new start. Preserve any trip already in progress.

The shared parser uses strict shapes, finite bounds, the 8 MiB mobile message ceiling and aggregate snapshot limits. Preview permits up to nine routes and 100,000 coordinates across them (the planner currently produces at most eight). Viewport dimensions/insets are bounded at 32,768 and must leave positive safe areas. Native separately limits page-to-host messages to 4,096 characters and checks origin, main frame and version. Do not assume native parses every field with the shared TypeScript Zod validator.

## Platform requirements and review

Check the Android module's Gradle dependencies, manifest, current [Car App Library releases](https://developer.android.com/jetpack/androidx/releases/car-app) and [Play target policy](https://support.google.com/googleplay/android-developer/answer/11926878?hl=en) for each release. The host Car API level is independent of the Android SDK version. Confirm template, permission, foreground service, notification and review requirements on the actual candidate.

## Desktop Head Unit on macOS

This is a reproducible test procedure, not a completed acceptance receipt. Google's [DHU guide](https://developer.android.com/training/cars/testing/dhu) documents the head-unit server and adb tunnel. Use a phone with current Android Auto or a **Google Play-enabled phone emulator** whose Android Auto installation/provisioning actually works. A plain AOSP or `google_apis` image is not equivalent. If Play reports incompatibility, record that blocker; do not substitute AAOS testing for Android Auto.

### Install and provision

Use JDK 17 and the same SDK path as Android Studio.

```bash
export JAVA_HOME="$(/usr/libexec/java_home -v 17)"
export ANDROID_HOME="$HOME/Library/Android/sdk"
export PATH="$ANDROID_HOME/platform-tools:$ANDROID_HOME/cmdline-tools/latest/bin:$PATH"
sdkmanager 'extras;google;auto'
file "$ANDROID_HOME/extras/google/auto/desktop-head-unit"
```

On Apple silicon, check the executable architecture and Rosetta availability if needed. Keep the bundled libusb beside the executable. If necessary, from that directory run:

```bash
chmod +x ./desktop-head-unit
```

Boot the Play-enabled phone emulator in Android Studio Device Manager, or connect a phone with USB debugging enabled. In T3, use the device tools and their returned command for app/settings interaction; adb remains appropriate for builds, installation, port forwards and logs. Sign in to Play and update Android Auto. Open Android Auto settings, tap its version repeatedly to enable developer mode, allow new cars and enable the applicable development/unknown-source setting for sideloaded templated apps. Choose **Start head unit server** in the developer menu.

### Build, install and connect

Use the actual implementation checkout and configured origins. Clean prebuild replaces generated native projects: keep no hand edits there, and do not run it while Gradle is using them.

```bash
# From apps/mobile, with JAVA_HOME and ANDROID_HOME above:
npx expo prebuild --clean --no-install
# From apps/mobile/android:
./gradlew :app:assembleDebug -PreactNativeArchitectures=arm64-v8a
adb -s emulator-5554 install -r app/build/outputs/apk/debug/app-debug.apk
adb -s emulator-5554 forward tcp:5277 tcp:5277
# From $ANDROID_HOME/extras/google/auto:
./desktop-head-unit
```

Replace `emulator-5554` with the serial from `adb devices -l`, and choose the build architecture for the device. For a single attached device, the tunnel is simply `adb forward tcp:5277 tcp:5277`. A debug/dev-client build can require Metro:

```bash
pnpm -C apps/mobile start
adb reverse tcp:8081 tcp:8081
```

Those commands assume the repository root and a single adb device; select its serial when several are attached. Also test a bundled build without Metro before claiming background readiness. The compiled default development origin is not an automatically running local web server; deploy a matching web build containing `/car` and the destinations bridge.

### Host configurations and test drive

Save the following as `openmapx-800.ini` outside tracked source:

```ini
[general]
touch = true
controller = false
resolution = 800x480
dpi = 160
framerate = 30
instrumentcluster = true
```

Create `openmapx-wide.ini` from it with `resolution = 1280x720`. Run each from the DHU directory, using the actual absolute config paths:

```bash
./desktop-head-unit -c /path/to/openmapx-800.ini
./desktop-head-unit -c /path/to/openmapx-wide.ini
```

Exercise dashboard split/full transitions and touch/rotary configurations using the SDK's `config/` samples. Record actual surface/stable/visible areas rather than assuming the configured video size equals the map area. Instrument-cluster emulation checks next-turn metadata. Rich secondary cluster-display emulation requires DHU 2.1 beta according to the checked guide; OpenMapX does not declare a separate cluster-map feature.

On a debuggable native build with development JS, start a ground trip after phone setup, then select **Test drive** in the car navigation actions. It substitutes the shared location driver and sends one fix per second through the same coordinator batch path: positions 10 m apart along the route (10 m/s, accuracy 5 m) from core's `simulatePositions`, the generator behind the web's navigation simulator. Permission checks still read real OS grants. Speed is constant; it is not a traffic or road-speed simulation. Stop or detach restores the production driver; it is not a production template action.

**Play review test drive (NF-7).** Release builds implement `NavigationManagerCallback.onAutoDriveEnabled`, which Play reviewers trigger with:

```bash
adb shell dumpsys activity service \
  org.openmapx.app/org.openmapx.androidauto.OpenMapXCarService AUTO_DRIVE
```

For the rest of that car session, route planning starts from a fixed point south of Alexanderplatz in Berlin instead of the phone's position, search ranks results around it, and Destinations offers "Test drive: Brandenburg Gate, Berlin". A trip started in this mode replays its route through the same simulated driver, installed when the trip starts its location, so no real location service runs. Use an instance with routing and search coverage in Berlin to reproduce the drive from any location. The phone still needs location permission ("Allow all the time"), because the shared start policy reads real grants. Nothing else can switch the mode on, and it ends with the car session.

During acceptance, cover phone-start then connect, car search/recent/saved-place preview and start, replacement confirmation, pan/zoom/recenter, reroute loading, day/night, split/full, reload, lock, Activity removal without force-stop, disconnect/reconnect, stop from either side and competing-navigation host stop. Check the cold-start rejection separately from resuming an existing trip. Record build/web/Android Auto/DHU versions, host API, session/revision continuity, notification behavior, frame/memory observations and inspected screenshots.

The car surface keeps the flat 2D navigation map. The phone's 3D navigation view (raised buildings, lane highlight on the road, raised arrow) never reaches it: the car map has its own JavaScript context, and its camera profile is always the 2D one.

## Checks and remaining qualification

Focused source suites exist for protocol/reconciliation, destination scoping, planning/cancellation, coordinator start policy and native templates/mapping, notifications and viewport math. Developer entry points are:

```bash
pnpm -C apps/mobile test
pnpm -C apps/mobile test:native
pnpm exec vitest run packages/core/src/navigation/carSurfaceProtocol.test.ts apps/web/src/app/car/carSurface.test.ts
# From apps/mobile/android, after prebuild, with a test device connected:
./gradlew :openmapx-android-auto:connectedDebugAndroidTest
```

`PresentationWebGlTest` is a bounded device harness using an ImageReader-backed VirtualDisplay and the installed MapLibre distribution. It checks rendering and display recreation without an Activity. It does not exercise a host `SurfaceContainer`, the deployed `/car` route, locked-phone behavior or RN bootstrap. JVM and browser fixtures likewise do not establish DHU acceptance.

Verify real head units, touchscreen and rotary controls, wired and wireless hosts, vehicle audio focus, locked-phone behavior, GPS and process recovery separately. Check arrival and trip ending on the oldest supported host. The remote map page has no guaranteed offline cold start.
