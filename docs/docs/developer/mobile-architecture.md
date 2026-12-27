---
title: "Mobile architecture"
description: "Trace the web and native parts of a session, handle the bridge and verify location, sign-in, speech and file sharing."
---

# Mobile architecture

The installed app in `apps/mobile` shows the web map in a React Native WebView at the selected server’s origin. The web page handles phone rendering, search and planning. The native shell handles permissions and system sign-in, and runs the trip session outside the page. A browser page runs the same session itself. The [device test guide](./mobile-feasibility.md) distinguishes source capabilities from behavior qualified on hardware.

## The authority matrix

| Concern                                                   | Browser or PWA                             | Installed shell                                                                                                 |
| --------------------------------------------------------- | ------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| Rendering, search and route planning                      | Web UI                                     | Web UI                                                                                                          |
| Road and transit navigation                               | Shared trip session, run by the page       | The same session, run outside the page                                                                          |
| Position, speech and a screen that stays on during a trip | Browser facilities, while the page runs    | Native, also in the background and with the page suspended                                                      |
| Get-off reminders                                         | On screen and spoken, while the page runs  | Native local alerts, with the notification grant                                                                |
| A trip after a restart                                    | Checkpoint in IndexedDB, offered to resume | SQLite session, resumed after a process restart                                                                 |
| One-shot location, settings and authentication commands   | Browser flows                              | Answered by the shell services                                                                                  |
| Deep-link delivery                                        | Browser flows                              | OS URLs validated, queued through document loading, delivered after bridge negotiation                          |
| Installed extension UI                                    | Loaded by the page from the instance       | Part of the page inside the WebView, with the page's full access; the SDK's device functions use the bridge     |
| Microphone input                                          | Subject to browser support and permission  | Native on-device search on iOS and Android 13+ when the voice probe answers available; WebView capture disabled |
| Offline map packages and glyphs                           | IndexedDB, OPFS and Cache Storage          | Native per-server archive store excluded from cloud backup, accessed through fenced `archive.*` bridge commands |
| Saving a file                                             | Download through a link                    | Android: the system save dialog, through `export.*` bridge commands. iOS: the page opens the share sheet        |

## The trip session

`packages/navigation-session` guides every road and transit trip, in a browser page and in the app. It keeps the state of one trip, turns positions into progress, decides what is spoken, looks for a new route after a wrong turn, asks for live data and publishes snapshots. The screens show what those snapshots say and change the trip only through `TripCommands`. Put guidance rules in the session or in `@openmapx/core/navigation`, so both follow them.

`createTripHost` connects the session to its surroundings: speech, reminders, storage, connectivity, permissions and the source of positions. The page supplies browser versions in `apps/web/src/lib/navigation/trip/pageTrip.ts`, and `PageTripRuntime` watches the position and holds the screen on. The browser keeps one trip at a time, for the account that started it. The tab that guides along it holds a Web Lock, so another open tab neither overwrites the checkpoint nor offers to resume the trip meanwhile. The app supplies native versions in `apps/mobile/src/navigation/createForegroundNavigation.ts`. Add platform code there only for something that a page cannot do, such as background location or an operating-system reminder.

The shell descriptor selects who runs the session before the bridge handshake. A page inside the app never starts one, even when the shell lacks the requested capability. This avoids duplicate location streams, speech and session records.

`apps/mobile/src/App.tsx` connects shell services and foreground navigation to `createShellBridge`. `NavigationCoordinator` serializes session commands. One-shot location, settings and browser sign-in wait outside that queue so a prompt cannot block location batches. A separate lock serializes permission prompts, including session start, one-shot location and microphone access.

Persist the current session in SQLite. Each fix commits only the session's state; the start package with the route has a row of its own, which is written and validated only when something about the route changes. A loaded package is frozen and shared, so replace it to change it. Every route of a trip has an ID of its own. An answer about a route counts only while the trip still follows that route. Ignore stale events, and deduplicate cues after recovery. A suspended page cannot be responsible for background progress or alerts. OS scheduling and permissions still determine whether the device delivers a fix or notification.

For transit, keep schedule-based estimates distinct from GPS and stale evidence. A timetable cannot prove which stop a rider has reached. Preserve the selected journey through refresh and never expose its rotating token in UI state, logs or bridge messages. See [transit navigation](./navigation-performance.md#transit-navigation) and [provider selection](./transit-integrations.md).

[Android Auto](./android-auto.md) uses a separate map WebView and templates. Keep a single navigation session across phone and car. Phone-projected Android Auto, Android Automotive OS and CarPlay require separate qualification.

## The bridge protocol

Negotiate the protocol and capabilities for each document. Accept messages only for the expected origin and live document. Pass `replyTo(command)` to `NativeBridge.send`. It includes the document nonce and a native generation counter. A replacement page can inherit the same nonce before the first load finishes. Each document start and handshake advances the generation, so late replies and handshake results are dropped. A sign-in result, a location fix or an archive reply for one page therefore never reaches the next. A command is answered with an acknowledgment only; what it changed arrives as a snapshot. Only messages native starts itself, such as snapshots, inbox changes and the end of a trip, go to whichever document is current. Cancel outstanding work at teardown. The shell answers a command it knows but cannot carry out with `unsupported-capability`. It drops a message type it does not know without an answer, so a page that uses a newer command must also handle the request’s timeout. Archive commands (`archive.*`) are always resolved natively against the selected server’s own directory using validated package and glyph identifiers, never raw page paths. Browser extensions inside the WebView share the page's access. Keep the exposed surface narrow.

The shell ignores a message ID that it already had from the same document. A page that reloaded can repeat a command about the trip with its old ID. The command then does not run a second time, not even while the first is still waiting for the user, and the page gets the answer that the first one had. The app keeps these answers for a day, so this also works after it restarted. It keeps at most 1,024 of them and drops a trip's answers when that trip ends. `snapshot.request` always returns the current state. `session.stop` and `session.complete` must name the trip they end. They run again and report the recorded end of a trip that is already over, but never end the trip after it.

### The native client contract

The car and the trip session call nine API operations themselves, without a WebView: geocode, directions, route match, navigation landmarks, navigation alerts, road conditions, country lookup, transit plan refresh and vehicle journey (for journey captures). They are declared as `nativeClientOperations` in `@openmapx/core/api-contracts`. Their requests name exactly what the app sends; their responses name the main fields the app reads and let other fields through, so the server may add fields but must keep these. What the providers supply inside a route, a road condition or a transit leg is not declared field by field: check by hand that a change to it leaves an older app working.

The same protocol number versions this contract. In the app the operations go through `createNativeApiClient` (`apps/mobile/src/api/nativeApiClient.ts`), which omits credentials and sends `X-OpenMapX-Mobile-Protocol: <MOBILE_PROTOCOL_MAX>`. The API's `onRequest` hook answers a header outside `[MOBILE_PROTOCOL_MIN, MOBILE_PROTOCOL_MAX]` with `426` and `code: "MOBILE_PROTOCOL_UNSUPPORTED"`; requests without the header (the web app) are not affected. The app treats a `426` as "update required": the car shows its update message for search and route planning, a reroute fails at once with `update-required` and the navigation notification asks for an update, and transit refresh and journey polling stop with the same notice. A restored transit session tries live times once after the app restarts. If the versions still differ, polling stops again. Voice references and the speed limits from route matching are optional: without them, prompts stay plain and only limits that the routing engine attached to the route are shown.

Within a protocol version the bridge messages and these operations only grow. You can add an optional field, or a message or operation that the other side can do without. Receivers ignore fields they do not know, so the server and the app update independently. Anything else raises `MOBILE_PROTOCOL_MIN` and `MOBILE_PROTOCOL_MAX` together: a field that is required, removed or changed, a new value of a closed list, and every field of the strict schemas for stored files and the planned journey.

`packages/core/src/navigation/__fixtures__/mobile-protocol-<version>.txt` holds the format that the version was published with. `mobileProtocolContract.test.ts` compares the schemas with it and refuses every change that is not such an addition. Record an addition by running the test with `-u`. After raising the version, delete the old file and run the test to write the new one. `packages/core/src/api/contracts/native-client.test.ts` checks that the declared requests match what the core fetch functions actually send.

These tests guard the declared copy, not the routes the server serves. No server route is registered from these schemas or checked against them, so a change to the geocoding, routing or transit route that drops or renames a field the app reads passes this gate. When you change one of those routes, compare its response with the matching `nativeClientOperations` entry by hand, and raise the protocol if a field the app reads changes.

Bridge requests use runtime timers by default. Preparation has a 15-second budget and ordinary reads have a five-second budget. Start's web request budget is ten minutes plus 15 seconds to accommodate permission screens and a settings round trip; a person can still keep native permission UI open longer. A start timeout requests a fresh snapshot without delaying the reported failure. The deadline does not cancel the native operation, and an authoritative snapshot can still show the trip as active later. A timed-out initial handshake requires a page reload to negotiate again.

A correlated `native.error` rejects the page's request with a `NativeCommandError` that carries the shell's code; it never resolves as the reply the command expected. A refusal that arrives after the page's deadline finds no pending request and is ignored. A reply that fails the page's schema fails its request at once with `invalid-response` instead of leaving it to its deadline; the page logs the message type, never its payload, once per type. The navigation commands treat `no-session` as done for End and for a settings change, because there is nothing left to end and the next start reads the stored preference. Every other refusal fails the command. A failed End asks for a fresh snapshot and shows a notice, a fresh one for each failure. A refusal says navigation is still running. No answer (a timeout or a lost channel) says the end could not be confirmed and asks the user to check the trip, because native may have ended it. A stop that names no session, sent when there is none, is answered with `no-session`.

When someone picks another route, adds a stop or removes one during a road trip, the page sends the new route with `session.replace` and shows it once the snapshot carries it. Snapshots hold neither the remaining stops nor the routing options, so the page reads both from the journey they do carry. `replaces` names the route or itinerary that the page had in view. A trip that follows another one by the time the command arrives, for example after a reroute, refuses it with `revision-conflict`, and the page asks for a fresh snapshot.

The session finds faster routes itself. Its snapshot carries the offer, and the page answers with `route.offer`: the offer’s ID and one of three answers. `accept` and `dismiss` are what the driver chose. `switch` means that the page took the route by itself after its countdown, so the route still counts as the router’s choice; the session refuses it while the driver cannot see the page, for example behind the list of servers. The route never crosses the bridge a second time, and an answer to an offer that has been withdrawn changes nothing.

Every native send reports `sent`, `queued`, `dropped` or `invalid`. Its payload is typed by the message type it names (`NativeToWebPayload`), so a wrong payload does not compile; the bridge adds the id of the command a reply answers. The page's fire-and-forget `send` is typed the same way (`WebToNativePayload`); its correlated `request` is checked against the same schema at run time. A message that fails its schema is not sent; the bridge records its type (never its payload) as a `typed.error` diagnostic. A correlated reply that fails its schema is followed by `native.error` with `internal-error`, so the page gets an answer instead of waiting out its deadline.

### Rollout order

The server and the app update independently as long as both speak the same protocol version. A new field may be missing on either side, so handle its absence.

A raised protocol version stops older apps from navigating with the new server. Make the matching phone build available before switching the web page and API together. Ask riders to finish active trips before changing versions. A rollback also needs compatible phone and server versions.

When the versions differ, **Start** explains which side needs an update. If the app cannot tell, it asks for an app or server update. Searching and planning remain available on a loaded page, but the page does not take over navigation.

Keep the fields needed to report a mismatch stable. The page sends `web.hello` with its build ID and range. The shell replies with a correlated `native.hello` containing its range, a null selection, no active session and the required capability flags set to false. The bundled offline map displays an update notice and stops before requesting snapshots or archives.

Queued navigation messages are stamped only after negotiation. Pending inbox items survive until a compatible page opens them, the user discards them, or their 24-hour expiry.

## Instances {/* #instances */}

Open **Servers** above the map. Choose a saved server, or choose **Add server**, enter the ASCII host name or HTTPS origin and tap **Check server**. Use Punycode for international host names. The check sends the server your IP address and the app’s protocol version. Check the displayed origin before choosing **Use server**. Only use servers whose operators and extensions you trust. They provide the page and can receive searches, routes, sign-in details, shared files and location. Open or discard pending shares before switching.

During guidance, choosing a different server asks whether to end the trip. **Cancel** keeps guidance running. **End trip and switch** stops guidance and cancels trip alerts before the new server opens. If tracking or alerts remain active, the app keeps the current server selected. Choose the server again to retry cleanup. If another trip starts during confirmation, the app leaves it running. A trip that was only prepared, and has not started, ends without a question. Finish any pending permission prompt on the current server first.

To forget an added server, choose **Remove server** beside its name. Check the address before confirming. End any trip on that server first. Removing the selected server opens the build’s default server, which always stays listed. Removing another server keeps the current selection. Removal deletes local trip records, alerts, cached replies, car destinations and native offline map archives for that server. It leaves the account and data on the server intact.

Removal also clears website data on the phone, including sign-in cookies, website storage, service workers and cached responses. Android and iOS can group servers under one registrable domain. Removing `a.example.org` can sign you out of `b.example.org` and erase its website data too. If the other server’s map is open, it stays open even if its stored data is gone.

If clearing fails, the server stays listed. Retry removal even if some website data has already gone. Older Android WebViews can only clear some data. Update Android System WebView and try again.

In a debug build, **Servers** → **Clear all website data** clears the app’s website data across servers and reloads the map. The server list, native navigation records and native offline map archives stay on the phone.

The build defaults to `https://openmapx.com`. `config/mobileConfig.ts` validates the default web and API origins, including public-host checks for release builds. Added servers serve the web page, `/health` and `/api` on one origin. Release builds require HTTPS. Use a publicly trusted certificate. A second port on the same host is refused because cookies can be shared across ports.

**Check server** sends `GET /health` with the app’s `X-OpenMapX-Mobile-Protocol` header and no cookies. The app offers confirmation only for a direct `200` response with `status: "ok"` and a numeric `mobileProtocol` matching the requested version. A `426` calls for an app or server update. If a healthy server fails verification, check that the reverse proxy forwards the header and does not cache the response. A probe without the header returns only `{"status":"ok"}`. The acknowledgement checks compatibility. You still need to trust the operator and each loaded document must negotiate `web.hello`.

One SQLite database stores the server list and selected origin. A trip belongs to the exact web origin that started it. Only that server can read or change the trip, see its alerts in a snapshot or retrieve its stop acknowledgement. The command cache keys replies by origin and message ID. The phone, background task and Android Auto restore the trip’s server as the selection before startup. All three use that selection until the next switch. Navigation discards buffered location fixes that predate the trip. Android Auto also rejects updates for a different server. Native API requests reject redirects.

Switching creates a new WebView, bridge and navigation composition. A failed selection read offers a retry without contacting another server. Map and navigation intents go to the selected server. An HTTPS link for another origin cannot change it.

The iOS build omits App-Bound Domains so added servers can use the document-start script and message handlers. The built-in offline map works independently of a service worker and WebView caches. See [offline storage](./offline-maps.md#download-and-storage-guarantees).

`App.tsx` applies an exact-origin navigation allowlist, WebView geolocation disabled on Android (the switch has no iOS counterpart) and denied media capture. The microphone boundary applies to browser capture, not native voice search. iOS denies capture with `mediaCapturePermissionGrantType="deny"`; the Android WebView patch denies audio and video capture. The web shell microphone flag remains false even when native voice input is available. Deep-link parsing reduces accepted links to a map query or an active-navigation intent; parser support does not establish end-to-end OS link delivery in the current app.

Self-hosted distributions need their own application identifier, scheme, signing, associations, origin and trademark-compliant name.

## Authentication

Email/password, verification, email-code password reset and TOTP use the web UI and its session cookie. Only the build’s associated host has a verified callback. On added servers, use email, password and TOTP in the web view. The shell answers provider and passkey requests with `auth.result` set to `unsupported` before generating a verifier or opening a browser. A handoff started on the default server can only return to the document that requested it. On the associated host, OAuth and passkeys go through `auth.open`: the shell opens `/mobile-auth` with `expo-web-browser` (a Custom Tab on Android, `ASWebAuthenticationSession` on iOS). That page signs the user in inside the real browser when needed and then hands back a callback code on `/mobile-auth/callback` of its own origin, a verified link: an Android App Link or an iOS Universal Link. The custom scheme still carries map and navigation deep links, but never the sign-in callback.

The verified callback needs an HTTPS origin whose association files name the build's application identifier and signing identity (see [Store operations](./mobile-store-operations.md#verified-links)). On iOS it requires 17.4 or later, where `ASWebAuthenticationSession` can match an HTTPS callback. On earlier versions the shell does not open a browser and answers `auth.result` with `unsupported` instead of falling back to a custom scheme; the sign-in dialog then explains that the device needs iOS 17.4 or later and turns off provider and passkey sign-in, leaving email and password. The deployment target stays at iOS 16.4. The deployment's well-known service lists the allowed app identifiers; development builds use `org.openmapx.app.dev` and their own signing certificate, so they complete the handoff only when the operator also lists that identifier (and, on Android, its fingerprint). A development build against a plain-HTTP origin, or without an Apple Team ID, cannot complete the handoff at all. When the OS does not take the link over, the browser shows the callback page, which asks the user to return to the app.

### Sign-in handoff

The shell opens `/mobile-auth` in the system browser with a random state and PKCE challenge. The user confirms the purpose of the transfer. Verified links route `/mobile-auth/callback` to the app. Accept the exact compiled origin, path and state. A custom URL scheme alone cannot establish that association. See [verified link setup](./mobile-store-operations.md#verified-links).

The API stores a hash of each short-lived code, expires it after two minutes and consumes it atomically, including on an incorrect well-formed verifier. The issue and exchange routes enforce trusted web origins. That check protects browsers and cannot authenticate the native app. Never log codes, verifiers or session credentials. Keep callback URLs out of normal deep-link handling.

### Account changes in the browser

Connecting an OpenStreetMap or Mapillary account, adding a passkey and allowing OpenMapX to write OpenStreetMap notes or edits also need the system browser. Each opens `/mobile-auth` with a purpose from the closed list `AUTH_PURPOSES`. The page names the account the browser is signed in to. For `add-passkey` it shows the account's passkeys. For `link-provider` it shows the connected accounts and, for a connected OpenStreetMap account, the permissions for notes and map edits. Each permission has its own button. It asks OpenStreetMap for that permission and those already given. The page leaves out a permission that the operator has switched off. The user makes the change there, returns to the same handoff after a provider's consent page, and chooses **Continue to the app**.

The app keeps its session, because the browser can be signed in to another account. For these purposes the page asks the API for no code. The callback carries a fixed word in its place, and `/api/mobile-auth/issue` accepts only `sign-in`. Whatever the outcome, the app reads the passkeys, connected accounts or OpenStreetMap permissions of its own account again, because closing the browser does not undo a change made there. The iOS build offers no provider for signing in, but can connect one to an existing account.

## Content Security Policy

`apps/web/src/proxy.ts` supplies a per-request script nonce. The production `script-src` excludes `unsafe-inline` and `unsafe-eval`; `strict-dynamic` allows scripts loaded by trusted scripts. Installed extension bundles load by `import()` from a nonced script under `'strict-dynamic'`, with no policy change. Inline styles remain allowed for runtime styling. Image and connection origins remain broad enough for configured map and data providers. These directives do not replace the bridge's document checks.

Inspect the served production headers and rendered page when changing CSP. Source and policy tests alone do not prove a deployed browser enforced it.

## Offline behavior

A captured route can advance without a network connection when the OS delivers location fixes. Foreground coasting cannot wake a suspended process. Losing connectivity leaves a loaded map in place. If the hosted document fails or the service worker returns its static offline page, the shell mounts the built-in map. Keep the `data-openmapx-offline` marker on the static page. The WebView can report the originally requested URL even when it receives that page.

The inline document has a separate channel. It can negotiate, read snapshots and read verified downloads for the selected server. It cannot navigate to the hosted UI or modify downloads. **Try again** replaces it with a new hosted document. The shell keeps **End navigation** available during a trip until the hosted document loads and completes the bridge handshake. If the renderer stops, the shell remounts the current view with a fresh channel up to twice per mode. After a third failure, **Try again** starts a new attempt. The native navigation runtime survives these changes. Test suspension, missing fixes, renderer loss, audio, alerts and recovery on the actual device.

In the installed app, downloaded offline map packages, package records and required glyph/script-font assets are stored by the local `openmapx-offline-archive` Expo module under app-private native storage excluded from iCloud and Android backups (`<documents>/offline/<instance-key>/` on iOS and `<noBackupFilesDir>/offline/<instance-key>/` on Android), keyed by the SHA-256 of the selected server’s exact origin. Downloads run in the foreground through the shared `OfflinePackageStorage` interface and transfer binary chunks over the bridge in 24 KiB base64 frames. Native code verifies the archive’s exact byte length and SHA-256 (`CryptoKit` on iOS, `MessageDigest` on Android) before finalizing and on open, while the web reader validates PMTiles headers and directories over ranged reads. Missing, truncated or bit-flipped archives are marked in an error state and excluded from rendering. See [Offline map packages and route snapshots](./offline-maps.md#download-and-storage-guarantees).

## Saving files

Give every file the page creates to `downloadFile` in `apps/web/src/lib/downloadFile.ts`. Built-in integrations import it from `@/integration-api/runtime/downloadFile`. Installed extensions cannot. A browser downloads the file. Neither web view does, so inside the shell `saveInApp` hands it to the system. It resolves to `false` when the file was not saved, and `FileSaveNotice` tells the user why. The shell saves one file at a time.

A file belongs to the session that asked for it. Take `fileSaveSignal()` before loading a file and pass it on, so that a file which arrives after the user has signed out is dropped.

On iOS the page calls `navigator.share`, which opens the share sheet with **Save to Files**. WebKit requires a tap within the last five seconds. If fetching the file took longer, a dialog asks for another tap.

Android's WebView has no Web Share. The page sends the file in 24 KiB base64 frames with `export.append`, where offset 0 starts a new file, and then sends `export.save` with a suggested name. The shell announces this with the `fileSave` capability and cleans the name again. The `openmapx-file-save` module collects one file, takes its type from the name and opens `ACTION_CREATE_DOCUMENT`, so the app needs no storage permission. Its copy is an open file in the app's private cache whose name is removed before anything is written, so nothing is left when the app is ended. It is closed after saving, cancelling or a failure, when the page goes away or repeats the handshake, and when the page sends nothing for a minute. While the dialog is open, the file stays, also for longer than that, until the user answers or the app's screen is closed.

The module writes only to a document that belongs to another app, and never deletes it, because it may be an older file the user replaces. It stays empty if Android ends the app while the dialog is open, and holds only a part if writing fails.

A file can have up to 50 MiB (`MAX_SAVED_FILE_BYTES`). The page stops loading a larger data export. It waits for the handshake before it says that an app without the capability needs an update. Never put a file name, its contents or a system error message in a log or a bridge error.

A link to a file that the server sends as an attachment does not pass through the page or `downloadFile`. The iPhone app would take the file for a new page and stay on its loading screen. Where `useOpensAttachments` returns `false`, load a small file and give it to `downloadFile`, as the audit log export does. Turn the button off for a large one, as for backups.

## Voice input

The native shell uses on-device recognition where available. Android requires API 33 or later, an on-device service and an installed locale. Missing models may trigger a download. On iOS, require on-device support for the requested locale. If the device cannot meet the requirement, keep text entry available. Never fall back to network recognition.

Deny WebView microphone and camera capture. Native recognition checks permission and requires a recent shell-observed touch for each start, with an exception for screen-reader activation. Use a new request ID per utterance. Ignore events for canceled or replaced requests. Release the microphone and resume eligible guidance on completion, cancellation, backgrounding and teardown.

OpenMapX does not persist audio or log transcripts. A submitted transcript follows the ordinary search processing and history rules, which can include network requests. Verify recognition separately from search using [the voice test procedure](./mobile-feasibility.md#voice-input-qualification).

## Reviewing native diagnostics

When the page fails to load or navigation needs recovery, tap **Review diagnostics** below the recovery actions. The native shell reads the local diagnostic buffer only for this preview. It can do so even if navigation startup failed. **Close report** discards the preview. **Share report** hands the exact displayed JSON text to the system share sheet. Pick a recipient there or cancel. Opening a share sheet does not confirm delivery. The app creates no temporary export file, sends no report to the WebView and has no automatic upload path. A recipient can keep its own copy.

The version 2 report includes the app version, platform, recovery screen, counts of location batches, audio outcomes, offline transitions and errors by category. It omits individual events, times, identifiers, positions, routes, speech text, links and credentials. `DiagnosticRepository` checks each event type, field and value at recording time. `buildDiagnosticExport` applies the same rules again to records from previous versions. Corrupt records cannot abort the whole report. Reading a report leaves stored rows unchanged. The local buffer uses the existing 5,000-row and 1 MiB limits, with no age-based purge.

## Native sharing and geographic files

Treat incoming URLs, text and GPX, GeoJSON or KML files as untrusted input. Validate the scheme, size and format before delivery. Bind the pending import to its recipient and document. Do not fetch a shared URL just because another app supplied it. Preserve cancellation and explicit user confirmation before acquisition. For iOS provisioning see [the Share Extension](./mobile-store-operations.md#share-extension-provisioning).

### Shared travel plans

German DB Navigator connection text is recognized before generic location search. The source-adapter registry in `packages/core/src/travel-plans/index.ts` is pure: new sharing apps implement `TravelPlanAdapter` and produce `SharedTravelPlan`; they do not change the native protocol or implement their own transit resolver. The DB adapter accepts an optional route header, explicit weekday/date/year, service, optional headsign, and ordered `Ab`/`An` station/time lines. Overnight calendar dates are inferred. Walking blocks, missing years, DST-discontinuous wall times, cross-offset travel and day-long transfers are unsupported. A DB booking link alone requests the full text; it is never fetched. The web app uses the same parser and resolver for text from its share target and for text pasted into the search bar.

A recognized connection is looked up at once through the configured OpenMapX API client. Station search supplies geographic anchors, corroborated by nearby baseline rail stops. Unrelated partial global discovery is not train identity evidence. Complete, non-stale anchored departure and vehicle-journey responses must confirm every operational train number and both scheduled stop times. The native app keeps the share after a failure, an ambiguity or a cancellation; the web app keeps it until its notice is closed. Cancellation of a **train** is displayed on the verified trip rather than replaced by another train. Current platform/delay changes do not change identity. The resolver bounds station records/candidate journeys and has a 60-second cancelable deadline. Exact availability depends on the enabled sources and their timetable horizon; historical trains can be absent.

`GET /api/integrations/transit/stops/:id/departures?time=<UTC ISO>&minutes=60` selects the explicit optional provider method `getDeparturesAt`; current-only providers return 501 rather than ignoring the anchor. Anchored requests have separate cache keys and `no-store` response headers. MOTIS local/hosted support this through their existing transport/source policy.

Keep the selected trip bound to the exact provider, stop IDs and scheduled instants. If an ordinary plan omits that train, `POST /api/integrations/transit/plan/resolve` accepts bounded references and checks the dataset epoch before structured reconstruction. Reject ambiguous matches and substituted legs. Preserve accessibility requirements and source credits. Derive displayed fares, cancellations, platforms and geometry from the provider. A changed trip should prompt a new selection.
