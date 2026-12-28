---
title: Mobile store operations
description: Signing material, verified-link setup, beta qualification and recovery.
---

# Mobile store operations

Use this runbook after the account holder confirms enrollment, legal identity and store access. The repository records placeholder signing identities and no physical beta reports. It does not establish current external account, upload or review status. Resolve the composition and build-input blockers in [Mobile release](./mobile-release.md) before preparing a store candidate.

## What lives where

| Material                                         | Storage                                                   | Commit to Git?     |
| ------------------------------------------------ | --------------------------------------------------------- | ------------------ |
| Apple Team ID and application identifier         | `apps/mobile/release/public-signing-identities.json`      | Yes, public values |
| Play app-signing and upload SHA-256 fingerprints | Same file                                                 | Yes, public value  |
| Apple certificate and private key                | macOS Keychain and encrypted offline `.p12` recovery copy | Never              |
| Provisioning profiles                            | Local signing setup                                       | Never              |
| Android upload keystore and passwords            | Encrypted password manager and two tested offline backups | Never              |
| Store API keys and app-specific passwords        | Keychain or approved secret storage                       | Never              |
| Reviewer credentials                             | Password manager; enter directly in the store console     | Never              |

`public-signing-identities.json` has `status: "pending-enrollment"`, `TEAM_ID` and `REPLACE_WITH_SHA256_FINGERPRINT`. Replace them only with verified public values. Its account-status note is not an external account inventory. These records feed the release checks; a deployment serves its associations from the well-known service settings described under [Verified links](#verified-links).

Record the issued Team ID, Apple application identifier, Play app-signing and upload certificate SHA-256 fingerprints. Update `status` to `enrolled` only after confirming enrollment. `pnpm mobile:release:prepare --development` displays pending values without requiring account access. Candidate and distribution checks refuse pending identities even with `--skip-gates`.

## Verified links

Check the default host in `OPENMAPX_MOBILE_WEB_ORIGIN` before signing. It defaults to `https://openmapx.com`. The app’s iOS associated domains and Android verified callback filter apply to that host. Adding a server in [Servers](./mobile-architecture.md#instances) does not change these associations. Test email, password and TOTP on added servers. Verify the default and an added HTTPS server with a publicly trusted certificate.

For both stores, disclose that route and reroute requests send trip and location data to the server the user selects, including during background guidance. Disclose too that [sharing an arrival](../features/directions.md#share-your-arrival) sends the position about every 20 seconds, also in the background, and shows it to anyone with the link. Distinguish these requests from on-device route progress. Check where each deployment sends searches, routes and location and how long its providers keep them. Removing a server from the phone leaves its remote records intact. Verify website data removal on a physical Pixel and iPhone, including the effect on sibling domains on iOS, before completing the store answers.

The well-known service renders `/.well-known/apple-app-site-association` and `/.well-known/assetlinks.json` when its container starts, from four service settings. Nothing is committed with real or placeholder identities: with no setting, both files are valid and claim no app, so no link opens an app and the in-app system-browser sign-in cannot complete.

| Setting                      | Value                                                                    |
| ---------------------------- | ------------------------------------------------------------------------ |
| `MOBILE_APPLE_TEAM_ID`       | The ten-character Apple Team ID that signs the iOS app                   |
| `MOBILE_IOS_BUNDLE_IDS`      | Comma-separated bundle identifiers, for example `org.openmapx.app`       |
| `MOBILE_ANDROID_PACKAGES`    | Comma-separated Android application ids, for example `org.openmapx.app`  |
| `MOBILE_ANDROID_CERT_SHA256` | Comma-separated SHA-256 signing-certificate fingerprints, `AA:BB:…` form |

Set them in the admin panel's form for **Well-Known Files**, or as `SERVICE_WELL_KNOWN_<SETTING>` in `infra/docker/.env` (for example `SERVICE_WELL_KNOWN_MOBILE_APPLE_TEAM_ID`), then render and apply the service. Set each platform's two settings together. A platform that is only half configured, or a malformed value, stops the container with a message naming the setting, rather than serving a file that never verifies.

The identifiers must be the ones the app was built with. The build takes them from its own configuration (`apps/mobile/config/mobileConfig.ts`): `OPENMAPX_MOBILE_APP_ID` (default `org.openmapx.app`) and `OPENMAPX_APPLE_TEAM_ID`. Release builds use the application id unchanged; **development builds append `.dev`** (`org.openmapx.app.dev`) and are signed with a different certificate. A development build therefore cannot complete the in-app sign-in unless the operator also lists its identifier, and for Android its signing fingerprint, for example `MOBILE_IOS_BUNDLE_IDS=org.openmapx.app,org.openmapx.app.dev`. The development build also needs an HTTPS web origin, and on iOS an Apple Team ID, for its associated domain to exist.

The Apple file claims `/`, `/navigation/active`, `/mobile-auth` and `/mobile-auth/callback` for every listed bundle, plus `webcredentials`. The Android file grants every listed package `handle_all_urls` and `get_login_creds` for the listed fingerprints, and the app declares a verified intent filter for `/mobile-auth/callback` on its web host.

### Choose the app signing fingerprint

Use the **app-signing key certificate** from Play Console for App Links. The upload key signs the bundle submitted to Google; it is a different identity from the certificate on the delivered app. Record and label both fingerprints. The validator rejects matching upload/app-signing values when both are supplied.

### Validating

Run from the repository root:

```bash
# Render the files with the service's script from the recorded public
# identities without contacting production.
pnpm -C apps/mobile exec tsx scripts/assert-store-links.mts --candidate --render

# After deploying real identities, inspect the HTTPS responses.
pnpm -C apps/mobile exec tsx scripts/assert-store-links.mts --distributed
```

For live checks, set `OPENMAPX_MOBILE_WEB_ORIGIN` to the HTTPS origin used for the build. It defaults to `https://openmapx.com`. If the origin in `public-signing-identities.json` differs, the check stops before sending a request. Confirm which host the build uses before correcting either value.

For development or candidate checks, `--local <dir>` reads files from a directory, for example ones copied out of the running container from `/var/lib/openmapx/app-links/`.

Distribution requires both live HTTPS documents. The network check rejects redirects, non-success responses, files over 128 KiB and content types other than `application/json`. It then checks content against the recorded identities. It does not prove that an OS has accepted the associations.

With the signed Android app installed, inspect platform verification:

```bash
adb shell pm verify-app-links --re-verify org.openmapx.app
adb shell pm get-app-links org.openmapx.app
```

For Apple, inspect `https://app-site-association.cdn-apple.com/a/v1/openmapx.com` and test cold and warm links on a physical device. Confirm the installed app actually handles the resulting intent; parsers and valid association files alone are insufficient.

## Create the Android upload key

1. Confirm Play App Signing and its recovery process in the actual app record.
2. Generate a dedicated upload key locally:

   ```bash
   keytool -genkeypair -v -keystore openmapx-upload.jks \
     -alias openmapx-upload -keyalg RSA -keysize 4096 -validity 10000
   ```

3. Store the keystore/passwords encrypted and make two offline backups on separate media. Test restoring a backup and signing with it.
4. Record the upload certificate and Play app-signing fingerprints separately.
5. Configure the external mode-`0600` properties file described in [Mobile release](./mobile-release.md#prerequisites). Confirm generated Gradle configuration consumes it and inspect the signed output. Copying the file alone does not establish signing.

If the upload key is lost, use the app record's upload-key reset process. Do not replace the delivered app-signing identity or change association files to an unrelated certificate as a workaround.

## Apple signing recovery

1. Create the distribution certificate under the correct team and keep its private key in the macOS Keychain.
2. Export an encrypted `.p12` recovery copy, store it offline and test importing it on a second trusted machine.
3. Configure local signing and provisioning for the device archive.
4. Record certificate revocation and profile-regeneration steps. After a revocation, replace affected profiles and inspect a newly signed artifact.

## Capabilities to enable, and to leave alone

The reviewed iOS entitlement surface uses Associated Domains. Keep unused capabilities, including push, iCloud, Sign in with Apple, App Groups, HealthKit and CarPlay, disabled. Compare generated entitlements and the final archive with `compliance/permissions.ts`; do not infer them from a console checkbox alone.

## Voice-search disclosure and qualification

Native voice search uses on-device recognition on iOS and Android 13+. It requests microphone permission on a microphone tap and speech-recognition authorization on iOS; the WebView still cannot capture audio or video. iOS requires the fail-closed package patch and locale-specific on-device support. Both iOS purpose strings describe the enabled local recognition path.

Review the `voice-search-audio` practice and regenerated store worksheets with the candidate. Audio is processed locally without OpenMapX transmission or retention; the transcript follows normal search and search-history rules. Model downloads require a network connection.

Qualify airplane-mode recognition, German and English place names, permission states, microphone release and guidance-audio coordination before making store claims. Accuracy and latency measurements require a consented recording set. See [On-device voice input](./mobile-architecture.md#voice-input) for the design and remaining checks.

## Manual checks

The scripts do not enroll an account, accept agreements, upload a build, submit for review or publish a listing. The account holder reviews those actions and the actual candidate, disclosures and evidence separately.

## Beta, then rollout

### 1. Qualify the candidate locally

Complete `apps/mobile/qa/release/matrix.md` on its required virtual paths. A reproducible functional failure blocks beta upload. Use `pending-physical` only for cases a virtual device cannot establish, never for an unrun virtual case. A changed candidate needs a new build number and the affected plus core checks rerun.

Build the phone app and the hosted offline page from matching sources. Check the [offline start and recovery path](./mobile-architecture.md#offline-behavior) on both phone platforms with website data cleared and again with the service worker’s offline page cached where supported.

A qualifying report permits beta upload only. It does not authorize store submission or public rollout.

### 2. Upload to a beta track

Use TestFlight or Play internal/closed testing after local sign-off. Retain the uploaded artifact hash and the store's processed version/build identity. Stores may transform, thin or re-sign delivery packages; where a processed binary hash can be obtained, record it and how it was obtained. Do not substitute the uploaded hash as proof of the installed bytes or invent a hash that cannot be retrieved.

For a new personal Play account, check the console's production-access criteria. The project's review checklist includes a closed test of at least 12 continuously opted-in testers for 14 days; the account holder must confirm the current rule and eligibility before scheduling production access.

### 3. Collect volunteer evidence

Collect sanitized reports for current-iOS iPhone, API 36 Pixel-class Android and a recent Samsung with default battery management. Follow `apps/mobile/qa/results/beta/README.md` and the ground, transit and secure-shell scenarios. Resolve every hardware risk before changing the driver decision to `beta-qualified` or allowing public rollout. Missing reports remain blockers.

### 4. Submit

Review store notes, privacy answers, declarations, artwork and the actual installed behavior together. The current reviewer notes are preparation checklists, not claims ready to submit. Freeze the reviewed web build for the review period so reviewers see the qualified UI and protocol pairing.

### 5. Roll out conservatively

Start with a limited rollout and review crash/ANR reports, background-guidance failures by device family and bridge handshake failures against the recorded beta budgets. Check the [web and native compatibility matrix](https://github.com/OpenMapX/openmapx/blob/main/apps/mobile/qa/webview/compatibility-matrix.md) for the supported pairing. Test both mismatch directions against deployed builds before widening the rollout.

### Halting

Use the store's staged/phased-release controls to stop further distribution. Already updated users keep the installed build. Prepare a corrected candidate with higher version/build values; a halt does not restore an older binary.

## Maintain native dependencies

- Upgrade Expo and React Native deliberately, outside candidate qualification. Regenerate and compare permissions, entitlements and the native surface.
- Check store target-SDK deadlines before planning an Android release.
- Inspect every bundled native library for 16 KiB page-size support after dependency changes; test with compatibility mode disabled.
- Derive protocol changes from the deployed-version matrix.
- Revalidate association files and device links after service or signing changes.

## Share Extension provisioning

Register both `<appId>.ShareExtension` and `group.<appId>.intake` in the Apple Developer account, and enable that exact App Group for the host and Share Extension provisioning profiles. The navigation widget must not receive the group. The extension inherits host versions and the configured Apple team. Rebuild native projects through CNG; do not edit generated targets or entitlements. Automatic App Store export still requires all App IDs and profiles to exist. Simulator builds do not establish production signing or App Store acceptance.

Reviewers can share a location or GPX/GeoJSON/KML file, choose OpenMapX, tap Add, finish the extension, then open the app to review/import it. The extension does not auto-launch the containing app. Test both this path and Files Open In, including cold delivery and an active trip. Shared items are local, bounded and expire after 24 hours. Import confirmation can initiate ordinary map/search requests; no sender URL is fetched or used to select a backend.
