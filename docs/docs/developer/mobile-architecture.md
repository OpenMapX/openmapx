---
title: Mobile architecture
description: Find the owner of a trip, change the WebView bridge safely and trace server selection, authentication and offline recovery.
---

# Mobile architecture

The phone app in `apps/mobile` loads the selected server's web map in a React Native WebView. Keep map rendering, search and planning in the web app. Put guidance rules in the [shared trip session](#the-trip-session), and device services such as background location in the shell.

If you're changing the bridge or an API called directly from the phone, check [compatibility and rollout](#the-native-client-contract) before changing any fields. Use the [device test guide](./mobile-feasibility.md) to qualify behavior on hardware.

## Where each feature runs {/* #the-authority-matrix */}

| Feature                    | Browser or installed web app   | Phone app                                                    |
| -------------------------- | ------------------------------ | ------------------------------------------------------------ |
| Road and transit guidance  | Page                           | Native host outside the WebView                              |
| Location and speech        | While the page runs            | Can continue in the background with OS permission            |
| Get-off reminders          | Screen and speech              | Local alerts with notification permission                    |
| Trip recovery              | IndexedDB checkpoint           | SQLite session                                               |
| Account                    | Web UI                         | Web UI and [system browser](#authentication)                 |
| Deep links                 | Browser                        | Shell validates, queues and delivers after negotiation       |
| Voice input                | Browser support and permission | [On-device recognition](#voice-input)                        |
| Downloaded areas and fonts | Browser storage                | [Native storage per server](./offline-maps.md#installed-app) |
| Saving files               | Browser download               | [Android save dialog or iOS share sheet](#saving-files)      |

Installed extension UI has the page's full access inside the WebView. Treat every capability exposed through the bridge as available to that code.

## The trip session

`packages/navigation-session` turns position fixes into progress, speech, reminders, route changes and live data requests. Screens render snapshots and send changes through `TripCommands`. Keep shared decisions in this package or `@openmapx/core/navigation`.

`createTripHost` takes adapters for position, speech, storage, permissions, connectivity and alerts. In a browser, `apps/web/src/lib/navigation/trip/pageTrip.ts` supplies them. `PageTripRuntime` watches position and keeps the screen awake. Where Web Locks are available, only the guiding tab can update or offer its [saved trip](./offline-maps.md#offline-navigation).

### Native navigation

The shell descriptor selects the host before the handshake. A page inside the shell never starts a second session, even if a capability is unavailable. This prevents duplicate tracking, speech and checkpoints.

- `apps/mobile/src/App.tsx` connects `createShellBridge` to shell services and `src/navigation/createForegroundNavigation.ts`.
- `NavigationCoordinator` serializes session commands. Keep one-shot location, system settings and browser sign-in outside that queue so prompts cannot block incoming fixes. Use the separate permission lock for session start, one-shot position and microphone prompts.
- `SessionRepository` commits state to SQLite per fix. Only write and validate the separate start package when the route changes. Replace frozen packages instead of mutating them. Ignore replies for an old route ID and deduplicate cues on recovery.

Keep one session across phone and [Android Auto](./android-auto.md), which has its own map WebView and templates. Test projected Android Auto separately from Android Automotive OS or CarPlay. Delivery of background fixes and notifications depends on the OS and permissions.

For [transit navigation](./navigation-performance.md#transit-navigation), preserve the chosen journey through refresh. A timetable cannot prove which stop a rider has reached. Distinguish stale evidence, GPS and scheduled estimates. Keep rotating provider tokens out of UI state, logs and bridge messages.

### Live arrival sharing

The page creates the [share](../features/directions.md#share-your-arrival). `sharing.update` with `start` hands the session the publish key, public token and owner. Only the session publishes progress, every 20 seconds and on arrival. Snapshots expose the token and owner but never the key.

Stop the matching token only. The page asks the session and API to stop independently. The session drops the key before contacting the server. If only the session confirms, warn that the last position can remain visible for an hour. If neither confirms, let the user retry.

`apps/api/src/services/trip-shares.ts` holds the latest update in primary process memory. A restart loses the share. It expires after 15 minutes without a first update, an hour without a subsequent update or 24 hours overall. Processes with `OPENMAPX_API_SERVE_ONLY=1` reject mutations with 503.

## The bridge protocol

Start with `packages/core/src/navigation/mobileProtocol.ts` for message schemas, `apps/mobile/src/bridge/nativeBridge.ts` for dispatch and `apps/web/src/lib/mobile/bridgeClient.ts` for page requests.

For a new request and reply, register the pair in `EXPECTED_REPLY` in `bridgeClient.ts`. An unexpected or unmapped reply rejects the pending request with `invalid-response`.

1. Check the exact origin and live document. Negotiate version and capabilities with `web.hello` and `native.hello` for every document. Stamp queued messages only after negotiation.
2. Enforce size limits before parsing, validate the schema and check aggregate route bounds before any side effects. Keep commands narrow. For instance, `archive.*` resolves validated IDs under the selected server's directory and accepts no raw path.
3. Use `sendReply` in `apps/mobile/src/bridge/bridgePort.ts`. It binds a reply to the document nonce and native generation and reports invalid payloads to the requester. Raw `send` only returns `invalid` to the caller. A replacement can reuse a nonce, so advance the generation on both document start and handshake. Drop late results and cancel outstanding work on teardown.
4. Use the acknowledgment to confirm a command and the snapshot to render its effect. Only unsolicited native events such as snapshots, inbox changes and trip endings target whichever document is current.

### Handle retries and stale results

The channel rejects duplicate message IDs in its recent history for a document. Across reloads, a trip command with the same origin and ID joins any pending execution or receives the stored reply. SQLite retains up to 1,024 replies for a day and drops the trip's replies when it ends.

`snapshot.request` always reads current state. `session.stop` and `session.complete` identify the trip to end. Repeating either can return the recorded end without affecting a new trip.

When changing routes or stops, send `session.replace` with the displayed route or itinerary ID in `replaces`. On `revision-conflict`, request a fresh snapshot. Read stops and options from the snapshot's journey. Display the replacement only when it appears there.

For faster routes, answer the snapshot's offer ID with `route.offer`. Use `accept` or `dismiss` for driver input. Use `switch` for automatic selection after the countdown. The session rejects automatic switches while the page is hidden and ignores withdrawn offers. Keep the route itself in the session.

### Diagnose missing replies

| Result                        | Handling                                                                                                                              |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Unknown command               | Expect no reply. Handle a timeout in newer clients.                                                                                   |
| Known but unavailable command | Handle `unsupported-capability`.                                                                                                      |
| Correlated `native.error`     | Reject with `NativeCommandError` and the shell's code. A late reply cannot settle an expired request but may still reach subscribers. |
| Invalid reply on the page     | Fail immediately with `invalid-response`. Log only the type, once per type.                                                           |
| Invalid send from native      | Record a `typed.error` with the type only. For a reply, send `native.error` with `internal-error`.                                    |

Type send payloads with `NativeToWebPayload` and `WebToNativePayload`. Check native outcomes (`sent`, `queued`, `dropped` or `invalid`). The page also validates correlated requests at runtime. Never include payloads in diagnostics.

Ordinary reads allow five seconds, preparation 15 seconds and starting a session ten minutes plus 15 seconds for permissions and settings. A deadline leaves the native operation running. On a start timeout, report the failure and request a snapshot. A late start can still succeed. Reload after an initial handshake timeout.

Treat `no-session` as complete when stopping a trip, ending sharing or updating settings. For other stop failures, request a snapshot. A refusal means guidance is still running. A lost channel or timeout leaves the outcome unknown. Ask the user to check the trip.

### The native client contract

Android Auto and background navigation call the API directly. `nativeClientOperations` in `packages/core/src/api/contracts/native-client/index.ts` covers geocoding, directions, matching, landmarks, alerts, road conditions, country lookup, transit refresh, vehicle journeys and shared progress.

`createNativeApiClient` omits cookies, rejects redirects and sends `X-OpenMapX-Mobile-Protocol` set to `MOBILE_PROTOCOL_MAX`. The API rejects unsupported versions with HTTP 426 and `MOBILE_PROTOCOL_UNSUPPORTED`. Web requests without this header are unaffected.

On 426, show the update notice in the car and navigation notification. Stop rerouting, transit refresh, journey polling and arrival updates. A restored transit trip tries live times once after restart. Missing optional landmarks and matched limits leave ordinary prompts and route-supplied speed limits available.

### Change a message or API

Run the contract checks from the repository root.

```bash
pnpm test packages/core/src/navigation/mobileProtocolContract.test.ts packages/core/src/api/contracts/native-client.test.ts
```

- **Compatible additions.** New fields must be optional and accepted by older readers. New commands and operations need capability checks or a fallback. Update the published fixture with `pnpm test packages/core/src/navigation/mobileProtocolContract.test.ts -u` and review the diff.
- **Breaking changes.** Raise `MOBILE_PROTOCOL_MIN` and `MOBILE_PROTOCOL_MAX` together for removed, required or changed fields, new closed-list values and any new fields in strict stored-file or planned-journey schemas. Delete the superseded `packages/core/src/navigation/__fixtures__/mobile-protocol-<version>.txt` and generate the new fixture with the same update command.

The tests compare declared schemas and requests produced by core clients. They cannot detect a server handler dropping a field. Check actual responses against `nativeClientOperations` and older readers, including provider-specific fields nested in routes, road conditions and transit legs.

### Rollout order

For a protocol change, make the matching phone build available before switching the web app and API together. Ask riders to finish active trips first. Rollbacks also need compatible server and phone builds.

Keep mismatch reporting readable across versions. `web.hello` sends the build ID and range. For incompatible ranges, return a correlated `native.hello` with the shell's range, null selection, no active session and required capabilities false.

A loaded page can still search and plan. **Start** explains which side needs an update where known. The bundled offline map stops before reading snapshots or archives. Pending inbox items survive until opened by a compatible page, discarded or expired after 24 hours.

## Instances {/* #instances */}

### Verify a server {/* #fixed-origin */}

The default is `https://openmapx.com`. `apps/mobile/config/mobileConfig.ts` validates the build's web and API origins. Added servers must serve the page, `/health` and `/api` at one origin. Release builds require HTTPS with a trusted certificate. A second port on the same host is refused because cookies span ports.

1. Open **Servers → Add server** and enter an ASCII hostname or HTTPS origin. Use Punycode for international names.
2. **Check server** sends a cookie-free `GET /health` with the protocol header. The server sees the device's public IP. Require a direct 200, `status: "ok"` and numeric `mobileProtocol` matching the requested version. A 426 requires an update. If the version is missing, check proxy caching and header forwarding. Without the header the endpoint returns only `{"status":"ok"}`.
3. Check the displayed origin before choosing **Use server**. Only add servers whose operators and extensions you trust. The operator and extensions provide the page and can receive searches, routes, sign-in details, files and location. The document still needs to negotiate the bridge.

A self-hosted distribution needs its own identifier, signing, scheme, associations, origin and trademark-compliant name.

### Switch or remove a server

Finish permission prompts and open or discard pending shares first. During guidance, choose **End trip and switch** to stop tracking and cancel alerts, or **Cancel** to keep navigating. If cleanup fails, the current server stays selected. Retry the switch. A new trip started during confirmation stays active. An unstarted preparation ends without confirmation.

**Remove server** deletes local trip data, alerts, cached replies, car destinations and native offline maps. It also clears website storage, service workers, cached responses and cookies. Removing `a.example.org` can sign you out of `b.example.org` and erase its website data even while that map stays open. Server-side accounts and data remain.

End the trip on that server first. Removing the selected server opens the permanent default. Other removals leave the selection unchanged. If clearing fails, the server stays listed even if some data is gone. Update Android System WebView if needed and retry.

In debug builds, **Clear all website data** reloads the map and clears website data across servers. It preserves the list, native navigation records and native archives.

### Keep sessions separate

SQLite stores the server list, selection and trip origin. The phone, background task and Android Auto restore the active trip's origin before startup. Only that origin may access the trip, alerts, replies or stop acknowledgment. Ignore fixes predating the trip and car updates for other servers.

Recreate the WebView, bridge and navigation host on switch. Retry selection read failures without contacting another server. Route map and navigation intents to the selected server. A link from elsewhere cannot switch it. Parsing a link alone does not establish OS delivery.

## Authentication

Email, password, verification, password reset and TOTP use the web session cookie. Provider and passkey handoffs require the build's associated HTTPS host and [verified links](./mobile-store-operations.md#verified-links). Added servers and iOS before 17.4 return `auth.result` with `unsupported` before opening a browser. Keep email and password available. iOS offers no provider sign-in but can connect a provider to an account.

### Sign-in handoff

1. `auth.open` opens `/mobile-auth` with random state and a PKCE challenge through `expo-web-browser`. Android uses a Custom Tab and iOS uses `ASWebAuthenticationSession`. The user signs in if needed and confirms the transfer.
2. The browser requests a code from `/api/mobile-auth/issue` for `sign-in`. Accept only the exact compiled origin, `/mobile-auth/callback` path and matching state through an Android App Link or iOS Universal Link. Keep callbacks out of ordinary deep-link handling. Never fall back to a custom scheme.
3. Return the code and verifier to the requesting document only. The WebView exchanges them with the state at `/api/mobile-auth/exchange`. The API stores only a code hash. Codes expire in two minutes and are consumed atomically even for a wrong, well-formed verifier.

Issue and exchange enforce trusted web origins, which protect browser requests without authenticating the app. Never log codes, verifiers or credentials. If the OS leaves the callback in the browser, check associations for the build identifier, Apple Team ID or Android signing fingerprint. Development builds need their own association for `org.openmapx.app.dev` and HTTPS.

### Account changes in the browser

Use `AUTH_PURPOSES` for account management. `add-passkey` shows the browser account's passkeys. `link-provider` shows OpenStreetMap or Mapillary connections. For OpenStreetMap, request notes and edits separately, retaining existing grants and omitting disabled actions. Return from provider consent to the same page and choose **Continue to the app**.

These callbacks use a fixed marker instead of a sign-in code. Keep the app session because the browser may use another account. Refresh the app's passkeys, connections and permissions even on cancellation. Closing the browser cannot undo changes.

## Content Security Policy

Inspect production headers and the rendered page when changing `apps/web/src/proxy.ts`. Production scripts use a per-request nonce and `strict-dynamic` without `unsafe-inline` or `unsafe-eval`. Installed extension bundles load through `import()` from trusted scripts. Runtime styles still allow inline values. Configurable map providers need broad image and connection sources.

Check the exact WebView origin independently. Android disables WebView geolocation. iOS has no equivalent switch and omits App-Bound Domains to support added servers. Deny audio and video capture through the Android WebView patch and iOS `mediaCapturePermissionGrantType="deny"`. Keep the web microphone flag false even when native voice input is available.

## Offline behavior

Losing connectivity leaves a loaded map in place. A captured trip can advance with OS fixes. Foreground position estimates cannot wake a suspended process.

- If loading fails or a static page has `data-openmapx-offline`, mount the bundled map. The WebView URL may still name the original page.
- On Android the service worker may supply a [stored copy](./offline-maps.md#copy-of-the-app) marked `data-openmapx-stored-copy`. Allow 20 seconds to complete its handshake. On timeout, reload if connectivity returned or open the bundled map. Leave unmarked server pages, such as a proxy login, open.
- Give the bundled document a separate channel for negotiation, snapshots and [read-only verified archives](./offline-maps.md#installed-app). Block writes and direct navigation to the server. **Try again** creates a fresh hosted document.

Keep **End navigation** available until the hosted document connects. On renderer failure, remount with a fresh channel up to twice per mode. Offer **Try again** after a third failure. The native session survives renderer changes. Verify suspension, missing fixes, audio, alerts and recovery on hardware.

## Saving files

Use `downloadFile` in `apps/web/src/lib/downloadFile.ts`. Built-in integrations import it from `@/integration-api/runtime/downloadFile`. Installed extensions cannot. Capture `fileSaveSignal()` before fetching and pass it to the helper so a late download cannot cross sign-out. The helper resolves to `false` if unsaved. `FileSaveNotice` explains failures.

The shell permits one file at a time up to 50 MiB (`MAX_SAVED_FILE_BYTES`). Check capabilities after negotiation. Keep file names, contents and system error messages out of logs and bridge errors.

- **iOS.** `navigator.share` opens the share sheet with **Save to Files**. WebKit requires a tap within five seconds. Ask for another tap after a slow fetch.
- **Android.** Check `fileSave`. Send 24 KiB binary chunks encoded as base64 with `export.append` starting at offset zero, then `export.save`. The shell sanitizes the name. `openmapx-file-save` derives the type and opens `ACTION_CREATE_DOCUMENT` without storage permission.

Android unlinks the private draft before writing. Close it on completion, failure, cancellation, document replacement, repeated handshake or a minute without data. Keep it during the picker until the user responds or the screen closes. Write only to another app's document. Never delete the destination, which may replace an older file. Interruption can leave it empty or incomplete.

Server attachments bypass this helper and can stall an iPhone WebView. When `useOpensAttachments` returns `false`, fetch small files such as audit exports and call `downloadFile`. Disable direct download of large files such as backups.

## Voice input

Use on-device recognition only. Android needs API 33 or later, an on-device service and an installed locale. Missing models may trigger a download. On iOS check on-device locale support. Keep typing available without a network recognition fallback.

Require permission and a recent shell-observed touch per start, except for screen-reader activation. Give each utterance a new ID and ignore cancelled or replaced requests. Release the microphone and resume eligible guidance on completion, cancellation, backgrounding and teardown.

OpenMapX stores no audio and logs no transcripts. Submitted text follows ordinary search and history rules, including possible network requests. [Test recognition separately from search](./mobile-feasibility.md#voice-input-qualification).

## Reviewing native diagnostics

From recovery, open **Review diagnostics** even if navigation startup failed. **Close report** discards the preview. **Share report** sends exactly the displayed JSON text to the system share sheet. The recipient can retain it. Opening the sheet does not confirm delivery. There is no temporary export file, WebView transfer or automatic upload.

Version 2 reports include app version, platform, recovery screen and counts of location batches, audio outcomes, offline transitions and errors. Exclude individual events, times, identifiers, positions, routes, speech, links and credentials.

`DiagnosticRepository` validates writes. `buildDiagnosticExport` rechecks older rows and skips corrupt entries without changing stored data. The local buffer has limits of 5,000 rows and 1 MiB with no age-based purge.

## Native sharing and geographic files

Treat URLs, text and GPX, GeoJSON or KML files as untrusted. Validate scheme, format and size before delivery. Bind imports to the recipient and document. Require confirmation before fetching linked content and preserve cancellation. See [iOS Share Extension provisioning](./mobile-store-operations.md#share-extension-provisioning).

### Shared travel plans

In `packages/core/src/travel-plans/index.ts`, implement `TravelPlanAdapter` returning `SharedTravelPlan` to support another sharing app. Reuse the web and native resolver without changing the bridge.

German DB Navigator connection text takes priority over location search in shared and pasted text. Supply weekday, date with year, service and ordered `Ab`/`An` station and time lines. Route header and headsign are optional. The parser infers overnight dates. Walking blocks, missing years, skipped or repeated local times, changes of offset and day-long transfers are unsupported. A booking URL alone prompts for the text without fetching the URL.

1. Resolve recognized text immediately through the configured API client. Anchor station matches to nearby baseline rail stops. Bound candidates and allow cancellation within the 60-second deadline.
2. Call `GET /api/integrations/transit/stops/:id/departures?time=<UTC ISO>&minutes=60`. Require `getDeparturesAt`. Current-only providers return 501. Both local and hosted MOTIS use separate anchored cache keys and `no-store` responses under their existing source policies.
3. Require complete, fresh departures and vehicle journeys confirming each operational train number and both scheduled times. Keep the provider, stop IDs and scheduled instants. If ordinary planning omits the train, `POST /api/integrations/transit/plan/resolve` checks bounded references and dataset epoch before reconstruction.

Reject ambiguity and substitutions. Ask for a new selection if the trip changes. Keep accessibility requirements and credits. Use provider fares, geometry, cancellations, platforms and delays. A cancelled train stays on the verified trip. Delays and platform changes preserve identity.

Timetable coverage may exclude older trips. On failure, ambiguity or user cancellation, native intake retains the share. The web page retains it until its notice closes.
