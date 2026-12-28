# Web / native protocol matrix

The shell and the web client both use protocol 6. The page negotiates it on every load. Intake also requires the `nativeIntake` capability and native offline map storage requires `nativeArchiveStore`. On Android, saving files requires `fileSave`. An incompatible pairing disables native navigation and prevents a second browser engine from taking over. **Start** identifies which side needs an update when the supported versions establish it. This matrix covers source behavior. Check deployed versions separately.

## Where this is enforced

The protocol contracts are covered by:

- `apps/web/src/components/panels/directions/RouteCard.test.tsx` checks update advice for older and newer phones and for a refusal without a clear direction.
- `apps/web/src/lib/mobile/MobileRuntimeProvider.test.tsx` checks that a page inside the app never runs a trip itself.
- `apps/mobile/src/bridge/compatibility.e2e.test.ts` covers the native bridge implementation
  against current and non-overlapping web ranges, through the real bridge.
- `packages/core/src/navigation/mobileProtocol.test.ts` covers the current vocabulary
  and exact request/reply correlation contract.
- `packages/core/src/navigation/mobileProtocolContract.test.ts` checks that the messages and the
  API operations only grow within a protocol version.

The composed shell reports actual navigation and optional module capabilities.

## The matrix

| Native | Web        | Handshake | Behavior                                                                       |
| ------ | ---------- | --------- | ------------------------------------------------------------------------------ |
| 6      | 6          | 6         | Navigation, bounded intake and per-server native archive store when available. |
| 6      | No overlap | Refused   | Update required; no browser navigation fallback.                               |
| 6      | Malformed  | Refused   | Channel stays unhandshaken.                                                    |

Coordinate protocol changes across the server, web build and native app. Unopened inbox items expire after 24 hours.

For a release run, record the installed package hash, source commit, receipt hash, compiled origin, protocol and web build ID. Repeat cold and warm callback handling on the processed store app after checking both served associations. A direct test key cannot demonstrate Play App Links.

## Manual checks on a virtual device

Run these when the protocol changes. Use **Servers** to add a second HTTPS server on a different host. Local HTTP requires a development build with a matching network policy.

- [ ] Check that a 426 response from `GET /health` shows the update notice and leaves the current server selected. Strip the protocol header at the proxy and verify that a plain health response does not offer confirmation. For the handshake cases below, use a server that acknowledges the requested version.
- [ ] Check the host and data disclosure before confirming. Switch and relaunch. Verify the new origin and a fresh handshake on both platforms, including iOS without App-Bound Domains.
- [ ] Try a different port on the first host. Expect refusal. Postpone an incoming GPX file and try switching. Expect the request to open or discard it first.
- [ ] During guidance, choose another server. Check the target origin, then tap **Cancel**. Expect guidance and alerts to continue on the original server.
- [ ] Repeat and tap **End trip and switch**. Check that guidance stops and its alerts are cancelled. The new page should receive `native.hello` with `activeSession: null` and an empty snapshot on request. Check that Android Auto clears the route and uses the new server. Switching back must not resume the ended trip.
- [ ] Share your arrival during guidance, lock the phone and open the link on another device. Expect the position to move on. Then end the trip and switch servers. Expect the link to say that the arrival is no longer shared.
- [ ] Simulate a failure to stop tracking or cancel an alarm. Confirm the current server remains selected with a cleanup warning. Restore the device service, choose the new server again and verify the app clears tracking and alarms before switching.
- [ ] Start another navigation before the first document finishes loading, while a one-shot location prompt or sign-in is pending. Finish the request after the new handshake. Even if the bootstrap nonce was reused, the replacement page must receive no previous result.

- [ ] Pair the current app with a protocol 5 page. Tap **Start** and check that the message directs you to the server operator. Try a protocol 5 app with the current page and check for the app update message.
- [ ] Pair it with a protocol 6 page, also one from another release that speaks the same version. Confirm that version is selected and the advertised capabilities match the services available in this build.
- [ ] Point it at a web build advertising a range above `MOBILE_PROTOCOL_MAX`. Tap **Start** and check that the message asks for an app update. Verify that browsing and route planning still work.
- [ ] Reload the WebView during an active session. Confirm a fresh handshake,
      then a full snapshot, then the UI showing the session at its **current**
      revision rather than the one it had before the reload.
- [ ] Deploy a web build with a different build id while a session is running,
      then reload. Confirm the session survives and renegotiates cleanly.
- [ ] Confirm that in every refused case above, no browser geolocation watch, no
      browser voice, and no browser session record appears.
- [ ] Reload during an intake chunk transfer: content remains pending,
      stale replies do not reach the next document, and explicit import can retry.

- [ ] Save an exported route, cancel a second one and save a third over the first. Check the notice after cancelling and open the saved files. On Android, reload during a transfer and check that the next export still works. Pair the page with an app that lacks `fileSave` and check that it asks for an update.

- [ ] Upgrade and downgrade with one supported area and one newer download on the same server. Confirm the latter retains its size and cannot serve tiles, be resumed or be silently replaced. Restore the newer reader, use **Check again**, and check that the original bytes still open. Repeat with missing metadata, a partial file and a second server. Confirm removal targets only the selected entry and fails if a download changes during confirmation.

## Bundled document

- [ ] Pair the bundled document with an incompatible shell. Check for an update notice and no snapshot or archive requests.
- [ ] On both platforms, test a failed document and a successful service-worker fallback with networking disabled. Confirm protocol 6 negotiates on the inline channel. Verify only snapshots and the selected server’s archive reads work. Reject writes, partial reads, location, sign-in and session commands.
- [ ] From a hosted page, request the server’s `/offline` page in a subframe and a popup. Check that the hosted view stays open. Load the same address in the main frame and check that the built-in map opens.
- [ ] Try a remote link, popup, redirect and back gesture. No remote page should appear inside the local view. Open **Credits** and verify that the complete wording and literal destinations are readable offline. Check that closing the dialog returns focus to the button. Retry the server while a read is pending and check that the new document receives no late reply.
- [ ] Complete the [cold start and renderer loss checks](./storage-checklist.md#cold-start-and-renderer-loss-on-a-physical-pixel-and-iphone) on both phones.
