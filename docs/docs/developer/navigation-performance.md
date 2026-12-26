---
title: "Test navigation and measure performance"
description: "Measure browser navigation on a phone and check transit progress, recovery and alternative journeys."
---

# Test navigation and measure performance

Use this runbook to compare navigation changes on the same physical phone. Record operation counts, frame pacing, battery use, and observed OS behavior under fixed conditions. Portable tests and simulator runs cover different contracts and do not establish physical-device thermal performance.

The HUD below measures the browser navigation shell. The Expo host has separate [native architecture](./mobile-architecture.md) and [release/device checks](./mobile-release.md); a passing browser run does not qualify background native guidance.

Append `?navperf=1` to enable the heads-up display (HUD). It keeps aggregate measurements in memory without coordinates, geometry, searches or request URLs. Select **export** to save them locally.

## The QA HUD

Add `navperf=1` to the query string of a navigation session (`https://…/?navperf=1`) and start guidance. A small dark panel appears on the left, next to the simulator panel (`?navsim=1`), with:

| Control              | Effect                                                                                |
| -------------------- | ------------------------------------------------------------------------------------- |
| **start** / **stop** | Attaches or detaches all measurement. Nothing is measured before the first **start**. |
| **reset**            | Zeroes the aggregates and restarts the measurement window without detaching.          |
| **export**           | Downloads the current aggregates as `navperf-run.json`.                               |
| **meta**             | Reveals the scenario picker and the manual test-metadata fields.                      |

The readout refreshes once per second. The measurement frame loop runs separately while recording is active.

### What it records

- frames: frame-to-frame deltas from a `requestAnimationFrame` loop: implied FPS, the p95 over the retained window, and how many frames exceeded 32 ms and 50 ms.
- long tasks: browser `longtask` entries (count, total, longest). Shows `n/a` on browsers without that entry type; use Chrome for a real run.
- map: MapLibre `render`, `move`, `moveend` and `idle` event counts.
- progress: navigation-store publications, split into "publications that changed the progress object" over "all store notifications".
- net: resource-timing counts, total duration, transfer and encoded bytes bucketed into `tile`, `road-conditions`, `routing` and `other`. Each URL is classified on arrival and thrown away immediately.
- metadata: device model, browser version, build SHA, brightness percent, network type and scenario. All typed in by you; nothing is sniffed from the device.

Retention is bounded (at most 1,000 retained frame samples; everything else is an online aggregate), and all of it is discarded when the overlay unmounts.

Use the DevTools Memory panel for heap measurements. Chrome’s heap sampling flags can affect timing.

## Canonical scenarios

Run each of the four scenarios in the simulator panel.

1. city: 10 minutes at 14 m/s on a normal route.
2. highway: 10 minutes at 33 m/s on a normal route.
3. city + reroute: 10 minutes of city driving containing exactly one off-route/reroute sequence (use the simulator's off-route toggle).
4. stationary: 5 minutes parked in follow mode.

Repeat runs 1 and 2 with the navigation menu's **3D view** row on, against the same runs flat. Leave the camera alone: 3D navigation picks its own zoom and tilt. The 3D runs pass when the whole-run mean frame time stays within 1.5× the flat run and fewer than 1% of frames exceed 50 ms. The 30-minute release-gate run is repeated in 3D.

The HUD's p95 covers only the retained window (the last 1,000 frames), not the whole run. Compare whole runs by their mean frame time and their share of frames over 50 ms.

Use the **same** recording (record/replay in the `?navsim=1` panel) or the same generated route before and after an optimization. The simulator shows the loaded recording's fix count and wall-clock length so you can confirm it is the same artifact.

**Use 1× playback.** Faster playback changes the amount of work per second and distorts frame, battery and thermal measurements.

## Compare adaptive and fixed detail

Start with the default adaptive view. Repeat the same route with `?navsim=1&navperf=1&fixedDetail=1` to hold optional scene detail steady. This control requires `navperf=1` and keeps the device's existing object limits. Record the setting with the export. For browsing, repeat a tilted pan across a forest and a city with the same viewport, zoom, pitch and bearing. Include a stationary interval to check that the scene stops requesting frames.

The tilted map samples a browser frame after each active render. Two consecutive five-second windows averaging over 40 ms per frame or with more than 10% of frames over 50 ms reduce optional work. Restoration requires four healthy windows averaging at most 36 ms with fewer than 2% over 50 ms, plus a settled camera. Only sampled frame intervals count. Waiting on an idle map does not advance recovery.

Check that the early skyline, horizon, planted trees and landmark upgrades respond to load while the route, signals and lane guidance remain readable. Compare the same city approach at 14 m/s, including a turn behind a building. Check both sides of zoom 17 as traffic lights switch between flat icons and available 3D poles. Record frame timing, power and thermal results separately from counts of submitted geometry or cancelled requests.

## Device protocol

### Build and serve

1. Build the production PWA (`pnpm build` in `apps/web`, or deploy the build you want to measure). Avoid dev builds: hot reload, source maps, and React development mode dominate the profile.
2. Serve it over HTTPS to the phone (staging deployment, or a TLS tunnel to the local build). Geolocation and service workers need a secure context.
3. Note the exact build SHA. It goes into the export metadata.

### Fix the conditions

Everything below stays identical across the before and after run:

- brightness: a fixed percentage, auto-brightness off. Display power usually dominates the total.
- screen: on for the entire run, device not in a case, resting on the same surface (a case or a car mount changes heat dissipation more than most code changes do).
- network: the same radio type (record `4G`, `5G` or `Wi-Fi`), same location, comparable signal strength.
- route, zoom, pitch, overlays: same route, same camera mode, same layers enabled.
- battery: start in a comparable state of charge (for example 80 to 90%), not charging. Charging heats the battery and invalidates the thermal comparison.

Run each scenario twice: once with live traffic/conditions enabled and once with them disabled. The delta between those two is what tells you whether the live data plane or the render loop is the cost driver.

### Instrument and trace

1. For an Android Chrome diagnostic trace, enable remote inspection and open `chrome://inspect` on the host. Record whether debugging and a cable were attached. A charging USB trace is a separate diagnostic run; repeat thermal and battery measurements unplugged, with the same debugger state before/after.
2. Start navigation and let the session warm up for five minutes. Click **start**, then **reset** if you recorded the warm-up. The exported window should cover the declared scenario, not initial style/tile loading.
3. In the diagnostic run, record a DevTools **Performance** trace for at least two minutes of the measured scenario. Save it privately for inspection.
4. Complete the scenario, click **stop**, then **export**. Save `navperf-run.json` with the run conditions and any separate diagnostic trace. The 30-minute release run below is additional to the shorter scenarios.

### Record the physical outcome

For each run, write down:

- battery percentage at start and at end (and the elapsed wall-clock time);
- whether Android showed a thermal warning, throttled, dimmed the display, or disabled mobile data;
- whether the browser tab was killed or reloaded;
- the trace filename, the exported JSON filename, and the build SHA.

:::danger[Keep trip recordings private]

A `?navsim=1` recording can contain real GPS fixes and route geometry. DevTools traces can include URLs and private inputs. Check manually entered metadata in the HUD export before attaching it to a public issue.

:::

## Operation-count budgets

Use operation counts to detect redundant work independently of device speed. Elapsed time still matters on the target device. The budgets below are maintenance contracts, not evidence that an arbitrary phone passes the thermal gate. Read the owning implementation and its adjacent tests when changing one.

| Budget                                                                                                                                                                | Implementation and regression entry point                                                                          |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| One marker attachment per map/session; no perpetual no-fix or settled animation loop; preserve moving camera/puck cadence                                             | `apps/web/src/lib/navigation/useNavCamera.ts`, `navCameraScheduler.ts`, and adjacent tests                         |
| One navigation-store publication per accepted real fix                                                                                                                | `packages/core/src/stores/navigationStore.ts` and navigation-engine tests                                          |
| No full route snapshot or route-package geometry scan between checkpoints                                                                                             | `apps/web/src/lib/navigation/useNavigationSessionPersistence.ts` and adjacent tests                                |
| No full active-route GeoJSON upload for progress-only changes                                                                                                         | `apps/web/src/components/map/layers/NavigationRouteLayer.tsx` and adjacent tests                                   |
| One road-condition request/polling/projection owner per route/window revision across engine, alerts, and map-layer extensions                                         | `apps/web/src/components/navigation/NavIncidentsProvider.tsx` and `apps/web/src/lib/navigation/useNavIncidents.ts` |
| Bound viewport scheduler evaluations independently of `moveend` frequency                                                                                             | `integrations/road-conditions/viewport-scheduler.ts` and adjacent tests                                            |
| No cold dialog/menu/root render on progress-only updates                                                                                                              | `apps/web/src/components/navigation/navigationRenderBoundaries.test.tsx`                                           |
| Sub-quadratic flow-overlap operation growth                                                                                                                           | `packages/core/src/navigation/flowProjection.ts` and `__tests__/flowProjection.test.ts`                            |
| No production reference to the test-only `snapToRoute` oracle; prepare matchers once per stable geometry or ephemeral batch, outside point/sample/waypoint/stop loops | `packages/core/src/navigation/routeMatcher.ts` and consumer tests                                                  |

The HUD's `map`, `progress`, and `net` counters show aggregate runtime activity. Use focused tests, traces, and source inspection for budgets the HUD cannot identify directly, such as marker attachment, source uploads, and component renders.

## The release gate

The gate is thermal and is measured on the same device before and after:

> A 30-minute full-quality navigation run must complete without an OS thermal warning, a connectivity shutdown, a browser tab death, or steadily worsening frame time.

Do not invent a universal temperature or a battery-percent-per-hour threshold. Display brightness, radio conditions and battery health dominate absolute values, so only the same-device relative change between two runs is meaningful.

## Investigate a regression

Compare results on the same hardware under the same conditions. Inspect the trace for long tasks, layout, paint, style updates and WebGL work. Isolate one change and repeat the same route before attributing an improvement. Keep screenshots, logs and manual metadata free of location and account data.

## Transit navigation

### Rider and service evidence

- Walking finishes inside the target area. A projected fraction alone cannot establish arrival. Walking steps reuse the ground navigation step gate and voice distance tiers. Repaired walking instructions preserve turn icons.
- Boarding and alighting require rider confirmation. Undo restores the preceding phase within 120 seconds (`TRANSIT_UNDO_WINDOW_MS`). In the installed app the location stream keeps running after an arrival only until that window closes for the last confirmation (at least 10 s, for the arrival announcement), so an undo resumes a tracked trip. Adjacent rides require separate confirmation; an explicit interline continuation supports staying aboard. Spoken prompts come before the action: to board once a ride is the current leg, and to get off or change near its last stop, or to stay seated where the vehicle continues as the next ride. The confirmations themselves are silent.
- The stop cursor indexes occurrences, including repeated IDs on loops. Ordered geometry, sequential proximity, plausible movement and a bounded search prevent distant projections from skipping stops. The first aboard fix anchors progress; subsequent jumps require plausible movement since the last trusted update or two consistent corridor fixes. An unreliable projection surfaces uncertainty. A GPS approach alarm also requires being within 1 km of the final captured stop; one remaining stop alone is insufficient on a long nonstop ride. Scheduled departure/arrival timestamps select repeated boarding/alighting visits; an ambiguous scheduled match stays unavailable. Missing stops never produce invented stops.
- Fixes must have valid coordinates and accuracy at most 100 m, be no older than 30 seconds, no more than 5 seconds ahead, ordered, and not coasted. The last accepted fix owns the rider marker and camera. Route projection is separate.
- Live refresh must preserve structural journey identity. Only matching captured stop sequences receive new predictions; the rider cursor is not reset. A changed selected trip is rejected, not adopted as a refresh.

### Host ownership

The browser keeps the active tick state and captures in the navigation store. It has one location watcher and a visible-page freshness tick. A component remount preserves progress; a full reload ends this volatile session.

Native exclusively owns location delivery, durable session state, speech, scheduled alerts and the rotating refresh token. The page renders sanitized full/progress snapshots, including captured stops and planning requirements. It runs no second transit engine or token consumer. The persisted session schema is version 2; older sessions are discarded, with no migration.

`transit.action` is bounded by the bridge schema and checked against session ID, itinerary fingerprint, expected phase and leg. Normal GPS revision increments must not invalidate a rider's tap. Action IDs and the durable command ledger suppress retries. The coordinator commits before publishing or acknowledging; revisions order snapshots. Native capabilities advertise `transitActions` so unsupported shells cannot show apparently working controls.

Once the page adopts a transit session, a full snapshot at a lower revision is ignored, including a delayed command response after a newer publication. A new page or session can establish its baseline at any revision. A newer prediction can still bring a delayed service back to its scheduled time.

Progress snapshots must update the nested `transitProgress` read model as well as the envelope revision. The banner, position dot and camera subscribe to that object. An empty progress value retains the previous position. A revision gap requests a full snapshot rather than applying a partial update to the wrong base.

Native live refresh runs outside the coordinator queue, in foreground and headless compositions. Its result re-enters through a generation/request/session guard and preserves current tick state. Prepared geometry and captured stop projections are reused across storage reloads until the navigation data revision changes. The headless callback waits for its bounded remote work to settle. A potentially spent token is not retried after ambiguity. Broken live updates retain the selected itinerary and are visible in the read model. Scheduled get-off backups arm only in the riding phase and are reconciled on alight/undo. Their text identifies them as time estimates.

### Walking map and departure freshness

The active walk uses the walking route palette: a blue remaining path with white casing and a grey traveled path. It follows the navigation itinerary, including repaired walking geometry and native-restored trips without a directions preview. Progress updates change the route paint without uploading its geometry again.

Walking follows the actual GPS position in a close, flat view with more room ahead of the walker. Course-up uses the nearby walking geometry only when the position is trusted and respects the north-up setting. A pinch retains the user's zoom, and a pan releases follow. Fixes yield while a gesture is active. Waiting and riding return to the broader north-up transit view.

An unavailable live feed labels a retained realtime estimate as the last known departure, never as a scheduled time or a live update. Browser journeys without a refresh token use the same last-known label. A broken one-time token chain remains disabled rather than retrying a potentially consumed token. The browser tracks this separately from the general live-updates warning: fresh vehicle journey data can clear that warning while the itinerary departure remains last-known. Tokens expire after 15 minutes without rotation; an expired or ambiguous request requires explicit journey replacement to start a new chain.

After a connection interruption, the browser requires a new complete realtime response for every tracked remaining vehicle journey before clearing the warning. Cached success, partial or stale responses and responses received while offline do not establish recovery. Query update counters preserve this distinction even when timestamps repeat or the device clock changes. Recovery refetches run every 30 seconds only while needed, in addition to the current leg's normal polling. A final walking leg with no remaining trip IDs can clear the connectivity warning on reconnect. Starting or replacing a journey preserves the browser's offline state. Native snapshots retain their own live-status authority.

A refresh-chain failure can briefly raise the general warning again until new vehicle responses independently verify recovery. If a diversion changes the captured stop sequence, the warning remains conservative: fresh data alone does not replace the rider's selected stop occurrences. Use explicit alternatives to adopt a changed journey. Native and live-provider field travel require separate verification from the browser recovery tests.

Navigation, departure boards and journey details share the scheduled/expected clock display. A changed clock strikes the timetable and shows the prediction with a positive delay in minutes when late. Delay comes from explicit timestamp pairs, measured between their displayed minute boundaries. A numeric delay hint alone never creates a prediction. Arrival and departure pairs stay separate at stops with dwell time. The selected leg owns the navigation timeline's boarding and alighting clocks, with captured stops as fallback only for an invalid leg endpoint. Interior stops use their capture, which can refresh separately from the itinerary in a browser. A changed estimate without realtime evidence is labeled last known rather than scheduled. Directions can use a vehicle journey's explicit prediction at an endpoint. A timetable-only lookup retains the itinerary's prediction, and its supplier is not credited for a prediction it did not provide.

### Walking recovery and alternatives

`repairTransitWalk` changes only the current walking geometry, instructions and supplier metadata, with a validated endpoint within 50 m of the selected target. A sustained off-path position triggers bounded ground walking directions in the visible page, with a 30-second retry interval. Native adoption uses the typed `transit.walk-route` command and the existing committed session, preserving token, captures and selected rides. A late result after boarding or a journey change is discarded. Background walking recovery waits until the page is available. Because general ground routing has no wheelchair contract, required wheelchair journeys retain their path and direct recovery through transit alternatives instead.

Alternative queries preserve original planning requirements and destination. They are on demand, abortable and bounded. An onboard query is a labeled preview from the planned alight stop at its expected arrival time. Adoption requires a fresh actual off-vehicle position, matching journey identity, and a new captured package. Only explicit selection replaces the journey. Load failures, empty results, dismissal and stale responses do not change the followed connection.

### Verification

Use synthetic traces for delayed departures, tunnels, geometry disagreement, loops, repeated stops, ride-only and interlined itineraries, wrong-stop alighting, undo, rejected fixes and process restart. Browser tests cover capture/refresh ownership, camera release, walking repair and explicit alternative adoption. Native SQLite-backed coordinator tests cover durable acknowledgements and identity checks across location revisions. Render desktop and mobile states in an actual browser; jsdom serialization does not reproduce the custom bottom sheet's layout. Native device delivery and live-provider field travel remain separate checks.
