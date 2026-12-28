---
title: "Test the native app"
description: "Choose a source, virtual-device or hardware check and record what the candidate actually demonstrated."
---

# Test the native app

Use [the mobile architecture](./mobile-architecture.md) to identify the process responsible for the behavior. OpenMapX generates `ios/` and `android/` from `apps/mobile/app.config.ts`, config plugins and local native modules. Change the inputs and regenerate. Keep device evidence tied to the exact candidate.

The location driver remains provisional. Virtual devices can exercise launch, layout, permissions and injected events. Real suspension, background location, power management, battery use, audio routing and thermal behavior need physical devices. A successful launch without location callbacks does not qualify navigation.

## Android Auto qualification

The source includes Android Auto templates, a service-owned map WebView and a car runtime sharing the phone navigation authority. Follow the [Android Auto runbook](./android-auto.md) for the macOS Desktop Head Unit (DHU), debug test drive and protocol details. Android Automotive OS is outside scope; CarPlay remains blocked on Apple's entitlement.

Keep protocol/JVM/browser tests, the device-only Presentation/WebGL harness, DHU checks, real head-unit acceptance and Play review as separate evidence. A browser map capture or virtual-display test does not establish locked-phone, Activity-absent runtime bootstrap, notification/foreground-service coexistence or real vehicle audio. The current car start gate requires background permission and either a focused phone Activity or an already-running location service; general car-only cold-start trip creation remains unqualified.

Store metadata must not claim Android Auto until qualification on a real head unit and Google Play car review are complete.

## Voice input qualification

The [native voice-input design](./mobile-architecture.md#voice-input) uses iOS and Android 13+ on-device recognition behind the post-handshake `voice.probe` availability check. WebView microphone capture remains denied. Older Android versions keep voice input off. iOS requires locale-specific on-device support and our fail-closed package patch.

On the candidate binary, test airplane-mode recognition with installed German and English models, missing-model download and subsequent readiness, permission grant/denial/permanent denial/revocation, and microphone release after stop, cancel, backgrounding, screen off and document replacement. Check guidance cue hold/release and WebView capture denial. Model downloads need a network even though recognition does not. Accuracy and latency on a consented recording set remain unmeasured.

## The automated gate

Install the locked dependencies first. For native policy tests, use macOS with Xcode, an Android SDK and JDK 17 or 21. Run from the repository root:

```bash
pnpm mobile:verify
pnpm mobile:prebuild:check
pnpm mobile:bundle:check
```

### `pnpm mobile:verify`

Runs Jest, the native audio-policy suites, mobile TypeScript checks and the project's Expo doctor wrapper, in order. Jest includes the selected-origin policy, bridge, coordinator, processors and SQLite-backed repository tests. SwiftPM and Gradle run the tests of the native modules, and Gradle also compiles these modules and the Android app with them. They do not exercise the real `AVAudioSession` or Android `TextToSpeech` behavior. Compiling a Release build also does not establish that those APIs behave correctly on hardware.

The native test runner can generate the Android project if it is absent. With only one of the toolchains, run `pnpm -C apps/mobile test:native kotlin` or `pnpm -C apps/mobile test:native swift`. The **Mobile native code** workflow runs both for pull requests that change the app outside `src` or the locked dependencies. The Swift packages leave out the parts that need iOS or Expo, which only an iOS build compiles.

To check SDK compatibility separately, run `pnpm -C apps/mobile exec expo install --check` and `pnpm -C apps/mobile run doctor`. The project wrapper tolerates a version mismatch only while every requested update is younger than the workspace’s minimum release age.

If pnpm reports a trust downgrade, the age exception does not apply. Keep the locked versions and the mobile release blocked until pnpm accepts compatible versions under the workspace policy. When updating, review the `expo-asset>expo-constants` override in `pnpm-workspace.yaml` so the app resolves one native version of `expo-constants`.

Before changing `expo-task-manager`, check the version-specific Android patch in `patches/`. Verify that the new version preserves its behavior or port the patch. Force-stop the app during guidance with foreground-only location permission. After reopening, location updates must wait for **Resume**. Repeat `pnpm mobile:verify` and check the dependency inventory with `pnpm -C apps/mobile run inventory`.

### `pnpm mobile:prebuild:check`

This deletes and regenerates `apps/mobile/ios` and `apps/mobile/android` twice. Keep no hand edits or secret recovery material there. The script compares normalized identifiers, permissions, App-Bound Domains, background modes, URL schemes, entitlements, associated domains, transport policy, foreground-service type and SDK levels. It ignores nondeterministic project identifiers/order and fails if generated files are tracked by Git.

### `pnpm mobile:bundle:check`

Metro bundles `src/background/defineNavigationTask.ts` for iOS with `--dev false`. The source-map check rejects browser/framework dependencies on the headless path, multiple resolved versions of React, React Native, `expo-modules-core` or Zod, and feasibility-probe modules. It prints module count and bundle size. This is a graph-policy check for that entry, not an inspection of both final store binaries.

## The virtual-device procedure

First choose what you are checking:

- For Release-configuration build/install/launch, use the commands below with feasibility mode off. These use a development identity because `OPENMAPX_MOBILE_RELEASE=0`; Release configuration is not store qualification.
- For interactive probe delivery, use a development bundle with `__DEV__` true. `defineNavigationTask.ts` removes the probe branch from Release bundles, even when the overlay flag is present. A Release overlay showing zero callbacks cannot qualify the probe.

```bash
OPENMAPX_MOBILE_RELEASE=0 OPENMAPX_MOBILE_FEASIBILITY_MODE=0 \
  pnpm mobile:build:ios --device "iPhone 17"
OPENMAPX_MOBILE_RELEASE=0 OPENMAPX_MOBILE_FEASIBILITY_MODE=0 \
  pnpm mobile:build:android
```

For a development probe, set both flags in the terminal that serves the dev bundle and the terminal that generates/runs the app:

```bash
export OPENMAPX_MOBILE_RELEASE=0
export OPENMAPX_MOBILE_FEASIBILITY_MODE=1
pnpm -C apps/mobile start
# In a second terminal with the same flags, choose one platform:
pnpm -C apps/mobile ios --configuration Debug
pnpm -C apps/mobile android --variant debug
```

Use a simulator/emulator available on the host. For local HTTP development, configure the development origin at build time. Release defaults must pass public-host checks. Use [Servers](./mobile-architecture.md#instances) to test another HTTPS instance without rebuilding.

Android debug builds permit HTTP to Metro only through `10.0.2.2` (the emulator host alias), `localhost` and `127.0.0.1`. For a USB-connected physical device, forward the selected Metro port with `adb reverse tcp:8081 tcp:8081` and use loopback. These exceptions live in the generated debug resource overlay; release builds keep the compiled app's transport policy and ship no Metro exceptions. A debug build using an HTTPS web origin still needs this overlay.

With the developer probe running:

1. Press **Start**, read the disclosure, then press **Start** again while the app is foregrounded.
2. Grant foreground, then background location. Inspect `permission:` and `stream running:`.
3. Background the app and simulate movement with the simulator location controls or `adb emu geo fix`. Record callback and accepted/rejected-fix counts.
4. Press **Profile**. Verify one stream remains running and callbacks continue.
5. Press **Arm audio**. The next accepted callback should request one probe utterance; record the actual outcome.
6. Press **End**. Verify `stream running: false`. Treat `END FAILED: still running` as a failure.

Record only observed outcomes. Validate feasibility-format reports with:

```bash
pnpm mobile:qa:validate apps/mobile/qa/results/ios-simulator.json
```

## Hardware qualification

After local candidate qualification, test the exact processed TestFlight/Play build on current-iOS iPhone, API 36 Pixel-class Android and recent Samsung hardware with default battery management. Record installed version/build, source, web build and available artifact identity evidence.

Run the ground, transit and secure-shell scenarios. Keep reports at `apps/mobile/qa/results/beta/<version>-<family>.json`. The decision may move to `beta-qualified` only after all three family reports exist and every risk is resolved. The schema records those paths; maintainers must also inspect the reports and evidence behind them.

If the same driver-specific background-survival, delivery-gap, duplicate-stream or teardown failure reproduces twice on the same beta build, evaluate the narrow native `LocationDriver` replacement. Record both reproductions and the maintainer decision. Audio, WebView, configuration and engine failures belong to their own subsystems. The schema does not implement an automatic driver switch.

## Local smoke flows

Maestro runs locally against an installed simulator/emulator app:

```bash
pnpm mobile:smoke
MAESTRO_APP_ID=org.openmapx.app.dev pnpm mobile:smoke
```

If Maestro is missing, the wrapper **exits 0 with a skip message**. Report that as skipped. A flow that runs and fails makes the command fail.

| Flow                   | Required observation                                    |
| ---------------------- | ------------------------------------------------------- |
| `launch.yaml`          | No permission request at launch                         |
| `webview-reload.yaml`  | Reload rotates the channel and renegotiates             |
| `foreground-only.yaml` | Foreground-only guidance pauses when visibility is lost |

The bridge flows require the local protocol fixture and a development origin. They do not establish the same flow through the uncomposed production app.

## Secure shell verification

Run the automated gate, local smoke flows and `pnpm check-translations` when changing shell behavior. Record each executed, failed or skipped check separately. The bundle probe-exclusion check covers the background entry; inspect the final artifact for any remaining qualification UI or code before distribution.

## Storage cleanup

Repository tests inspect row counts and column names without exporting values. After terminal cleanup, keep only the bounded acknowledgement and stop-command deduplication receipt needed for idempotent replies. Active session, last fix, route, refresh token, alert rows and queued events must be gone.

Use `qa/beta/secure-shell-scenarios.md` for physical storage/lifecycle checks. A test database dump does not establish the state of an installed binary.

## Ground navigation qualification

`src/navigation/ground/ground.e2e.test.ts` exercises the coordinator, SQLite repository, processor, effect runner and snapshot publication with external clock/location/speech/network ports replaced. It covers monotonic progress and revisions, restart/redelivery cue deduplication, captured-route processing without network, failed reroute retention, stop finality and terminal cleanup.

### Background limits

OS location callbacks drive background processing. JavaScript timers cannot supply guidance while the process is suspended. Coasting is foreground-only and refuses stationary, off-route and rerouting states. Delayed batches can trigger bounded catch-up when a real fix arrives; they cannot create guidance during a total blackout. Ground cues older than ten seconds are recorded without speaking.

### Physical cases

Run `qa/beta/ground-scenarios.md` for locked-screen audio, delivery gaps, power management, battery, thermal behavior and Bluetooth. Use the synthetic fixture in `qa/fixtures/ground-field-route.json`; do not commit a person's journey.

## Transit navigation qualification

`src/navigation/transit/transit.e2e.test.ts` exercises the coordinator, repository and processor with external ports replaced. It covers increasing revisions, non-regressing legs, schedule fallback, restart cue deduplication, token exclusion from bridge output, whole-itinerary replacement and cleanup.

### Token handling

Native transit refresh has one rotating-token consumer. A rejected or ambiguous request breaks the chain and requires replan. Reuse is allowed only when the request is known not to have reached the server. Replan/replacement changes the generation so late work cannot adopt stale results. Never publish the token in a snapshot, diagnostic or error.

### Schedule estimates

Schedule-driven progress is an estimate, with `gps`, `schedule` or `stale` confidence. It does not establish the rider's underground station. Timers do not wake a suspended process to advance transit progress.

### Physical cases

Run `qa/beta/transit-scenarios.md`, including alighting alerts and Focus/Do Not Disturb behavior. Describe route shape and outcome without trip IDs, stop names, precise service times or coordinates. The synthetic itinerary fixture contains no recorded personal trip.
