<!-- Generated from data-practices.json by store-answers.mts. Do not edit by hand:
     update registry prose or this template and regenerate. --check verifies
     generated-file parity, not behavior, privacy classifications or approval. -->

# Apple App Privacy worksheet

DRAFT: qualification input. Do not transcribe these proposals into App Store
Connect until the exact candidate binary, served web/API builds, deployment and
configured providers have completed runtime and privacy review. Confirm the
answers against the current console questions on the day of submission. This
worksheet records no completed store review or proof of compliance.

Check the default host and an added host. Route and reroute requests send trip and location data to the server you choose. Account details and searches can also reach that server. Check which data it forwards to providers. Removing a server from the phone leaves server records intact. Verify each deployment’s disclosures, retention and background navigation behavior on the candidate build.

See [Mobile architecture](../../../docs/docs/developer/mobile-architecture.md).

## Does this app collect data?

Proposed answer: Yes. The registry includes transmitted route inputs, account
details and saved content. All category, purpose, identity and tracking values
below remain pending review; omitted rows do not establish an exemption.

## Data types collected

| Category | What | Purposes | Linked to identity | Used for tracking |
| --- | --- | --- | --- | --- |
| Precise Location | Start, destination and waypoint coordinates | App Functionality | No | No |
| Precise Location | Current position submitted for a reroute or replan | App Functionality | No | No |
| Precise Location | Position, destination, means of transport and arrival time of a trip the user shares, shown with the account name | App Functionality | Yes | No |
| Precise Location | Transit origin, destination, departure time, and a rotating refresh token | App Functionality | No | No |
| Contact Info | Email address, display name, and authentication credentials | App Functionality | Yes | No |
| Other Data | Saved places, labels, and app preferences | App Functionality | Yes | No |
| Precise Location | Trip names, stop coordinates, labels, place IDs, entrances, travel modes, times and route preferences | App Functionality | Yes | No |
| Other Data | Encrypted local review signing key material and public unlock metadata | App Functionality | Yes | No |
| Other Data | Signer session token, provider login information, review content and public signing identity | App Functionality | Yes | No |
| User Content | Review text, rating, nickname, photos and public signing identity the user chooses to publish | App Functionality | No | No |
| Coarse Location | Tile and imagery requests revealing the viewed area, with network metadata such as IP address | App Functionality | No | No |

## On-device voice-search audio

Convert one user-initiated utterance into search text using the OS on-device recogniser on iOS and Android 13+; no network recogniser fallback is permitted.

Audio is processed during the utterance only and is not retained by OpenMapX. Recording persistence is disabled. Transcripts are not logged by voice input; resulting search text follows normal search-request and search-history rules.

User control: Tap the microphone to start and grant microphone permission and, on iOS, speech-recognition authorization; tap again to stop. Backgrounding or leaving the page cancels. Revoke permissions in platform settings.

Proposed collection: Apple No; Google No.
Proposed Google sharing: No.
Purpose: App functionality.

Design classification pending candidate device/privacy qualification. Android below API 33 is disabled. iOS requires locale-specific offline support and the fail-closed package patch; no app-triggered iOS model download is used. Model downloads require a network; recognition does not. Only transcript text crosses the bridge, then ordinary search may transmit it.

These are design classifications, pending candidate device/privacy qualification.

## Tracking

Proposed answer: No. Verify the exact binary's dependencies and privacy manifests,
the served web code and provider behavior against Apple's tracking definition.
A declared `NSPrivacyTracking: false` does not establish runtime behavior.

## Transmitted data currently marked not collected (unresolved)

Under [Apple's collection definition](https://developer.apple.com/app-store/app-privacy-details/),
off-device access beyond the time needed to service the request in real time
counts as collection. Short expiry, hashing and an opaque code do not establish
that condition. Review server rows, logs, backups and partner retention.

The following retained registry values are unresolved proposals. No real-time
exemption has been approved here, including for distributor operational data.

- Network metadata including IP address and mobile protocol version: Draft request-processing exemption pending review of the chosen server’s access logs and retention.
- Android Auto search query and approximate location when available (coordinates rounded to two decimal places): Android Auto search is unavailable on iOS. Review searches made in the web view separately.
- A single-use callback code and a per-attempt PKCE verifier: UNRESOLVED proposal, not an approved exemption. The verifier is transmitted to the API and the server row is account-linked. An opaque code and short redemption lifetime do not establish Apple real-time-only retention or Google ephemeral handling.
- Install, crash and delivery data collected by Apple and Google: Pending review of distributor handling, developer access and the exact binary SDK inventory. The retained not-collected values do not establish a real-time-processing exemption or prove that the operator receives no store diagnostics.

## Location, specifically

Native permission and navigation components are intended to request background
location for a user-started trip, process progress locally and stop on termination.
The current installed shell does not compose that flow or a foreground-only
navigation alternative. Qualify both permission modes on the candidate device.
Route/transit requests transmit inputs; map and imagery requests reveal viewed
areas. Review other enabled web features before describing all location uses.

## Review required before submission

- The auth handoff sends the verifier through `auth.result` to the WebView and
  then to API `/mobile-auth/exchange`. Server rows contain an account ID;
  redemption expiry and eventual row deletion are different events.
- Saved places are readable by the server/operator and can be shared by bearer
  link. Local review keys are encrypted before upload. Shared signing sends a
  session token and review content through the API to Mangrove, which holds the
  signing key. Provider login also exposes browser request and login data. Public
  submissions use an authenticated relay, so identity linkage needs review.
- Sign-out does not clear every cache or downloaded offline area. Review local
  storage, cookie transmission and deletion controls separately.
- Provider retention is unverified. The proposed ephemeral values also need
  review for transit tokens serialized into native SQLite and diagnostics whose
  storage is limited by size without a demonstrated 24-hour purge.

Use the [user-data trust model](../../../docs/docs/developer/user-data-trust-model.md)
to review readers and storage. Complete candidate runtime/privacy qualification
and current App Store Connect review before approving any console answers.
