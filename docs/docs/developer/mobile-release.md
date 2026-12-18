---
title: Prepare a mobile release
description: Local candidate preparation, signing inputs, version checks and release limits.
---

# Prepare a mobile release

Mobile artifacts are built locally with Xcode and Gradle. Store enrollment, agreements, upload, review and publication are manual account-holder operations. The current source is not ready for a navigation store submission: signing identities are placeholders, the repository lacks evidence of iOS device qualification and physical beta testing.

## Confirm store access

The account holder needs an Apple Developer Program membership and App Store Connect access for Apple distribution, and a Google Play developer account for Play distribution. Verify current fees, identity checks, agreements and testing eligibility in the relevant enrollment flow before spending money or reserving identifiers. Repository files cannot establish whether an external account exists or which requirements apply to it.

### Before reserving anything

- Confirm rights to use the OpenMapX name in the stores.
- Confirm the legal seller identity and public contact details.
- Confirm `org.openmapx.app`, the `openmapx` scheme and `https://openmapx.com`.
- Confirm enrollment, signing and beta-track access with the account holder.

A self-hosted distribution uses its own identifier, scheme, signing material, associations, origin and trademark-compliant name. The build sets the default server and verified link host. People can choose another server in **Servers**.

## The distribution boundary

The installed WebView navigates only within the [selected origin](./mobile-architecture.md#instances). WebView camera and microphone capture is denied on both platforms; WebView geolocation is disabled on Android only, so on iOS page code can ask for location through WebKit's own prompt. Native on-device voice search is designed for iOS and Android 13+ with available on-device language support; it does not grant microphone access to the page. iOS requires the on-device recognizer patch; candidate device qualification is still required. See [On-device voice input](./mobile-architecture.md#voice-input) for the recognition boundary and open device checks. Extension UI an administrator installs is served by the instance and runs in the WebView as part of the page, with the page's full access. The WebView's own denials apply to it; the shell's feature flags only tell the host's code and the SDK's device functions which page APIs not to use, and do not restrict it. It can use the bridge's fixed message vocabulary like any page code but cannot extend it. The [authority matrix](./mobile-architecture.md#the-authority-matrix) lists what the WebView denies on each platform.

Run these focused checks after a boundary change:

```bash
pnpm -C apps/mobile exec tsx scripts/assert-shell-boundary.mts
pnpm exec vitest run --project web apps/web/src/extension-runtime/IntegrationSlot.test.tsx
pnpm -C apps/mobile test -- App.test.tsx
```

The source assertion checks the synchronous shell boundary. It does not inspect a store-delivered binary or qualify provider behavior on a device.

## Car support release gate

The [Android Auto implementation](./android-auto.md) uses phone-projected navigation templates and a separate service-owned map WebView. It does not add Android Automotive OS. CarPlay remains blocked on Apple's entitlement.

Keep the store metadata prohibition on Android Auto claims until the shipping candidate is qualified on a real head unit and passes Google Play car review. Source tests, DHU runs and local builds do not satisfy those gates. Review all applicable navigation quality requirements and recheck target API policy at submission time. Preserve evidence for host stop, notifications/foreground-service coexistence, vehicle audio, lock/reconnect and the documented car-only cold-start boundary. The current start gate accepts a focused phone Activity or an already running location service with background permission; it is not general headless first-time onboarding. The Android Auto module bundles Material Icons glyph paths (Apache-2.0, via MIT `@mui/icons-material`) for turn arrows and lanes; the release licence notices must list them.

## Check distribution licences

`apps/mobile/package.json` declares `AGPL-3.0-or-later`. The repository's licensing decision keeps it under that licence while it links the AGPL `@openmapx/i18n` package for shell strings and cue formatting. Shared `@openmapx/core` and `@openmapx/mobility-core` code is Apache-2.0, but that does not remove the i18n constraint.

`expo-speech-recognition` 57.1.1 is a community dependency by jamsch under MIT. The mobile dependency inventory reports licences but does not distribute notices, and the web notice generator excludes mobile dependencies. A mobile distribution notice remains a release gap.

### Changing the shell licence

The intended Apache-2.0 shell requires a maintainer-approved licensing decision for `packages/i18n`, with the necessary rights confirmed under the contribution terms. Until then, retain the mobile AGPL declaration and existing notices. Do not relabel the shell, omit notices or copy strings to conceal the dependency. See [Licensing](https://github.com/OpenMapX/openmapx/blob/main/LICENSING.md).

## The release pipeline

Run from a dedicated, clean release checkout after resolving the blockers below. These commands do not upload or publish:

```bash
export OPENMAPX_MOBILE_RELEASE=1
export OPENMAPX_APPLE_TEAM_ID=YOURTEAMID
pnpm mobile:release:prepare
pnpm mobile:release:ios
pnpm mobile:release:android
pnpm mobile:release:verify
```

Replace `YOURTEAMID` with the actual ten-character Apple Team ID. Keep the release environment consistent when generating native projects and building artifacts. `prepare` rejects the `.dev` identity produced without the release flag.

`prepare` validates inputs, then runs mobile tests, native tests, types, doctor, clean prebuild, the background bundle check, permission/boundary/compliance/link checks and root tests, types, lint and builds. It does not produce the final IPA or AAB, but **it does run builds and regenerate native projects**. Its `--skip-gates` option is a tooling rehearsal, not release qualification.

### Prerequisites

| Input           | Required source or location                                                |
| --------------- | -------------------------------------------------------------------------- |
| Node and pnpm   | `.nvmrc`, root `packageManager`, `release/toolchains.json`                 |
| iOS tooling     | Xcode 26.4 or newer; deployment target 16.4 in committed config            |
| Android tooling | JDK 17 or 21; set `JAVA_HOME` and ensure `java` on `PATH` agrees; SDK 36   |
| Apple signing   | Correct team, local Keychain identity and provisioning profiles            |
| Android signing | External properties file, default `~/.openmapx/android-release.properties` |
| Disk            | Space for two clean native generations, archives, bundles and symbols      |

The Android properties file must deny group/other access. Use mode `0600`:

```properties
storeFile=/absolute/path/to/openmapx-upload.jks
storePassword=REPLACE_LOCALLY
keyAlias=openmapx-upload
keyPassword=REPLACE_LOCALLY
```

Keep it outside the repository. `OPENMAPX_ANDROID_SIGNING_PROPERTIES` overrides its path. The script copies it into the ignored generated Android directory as `release-signing.properties`; protect and clean that copy as secret material. Never pass passwords as command arguments.

A release prebuild signs the release build type from that copy. It never falls back to the template's `debug.keystore`, whose password is public, so a release built without the file is unsigned. A development build's release variant keeps the debug key.

The script builds a signed AAB by default. `--apk` builds a signed APK instead, to install directly on a test phone. `--unsigned` builds an unsigned APK as a tooling rehearsal. Neither APK is a store candidate.

To test a release build on your own phone, sign it with a separate local test key, not the upload key. Android refuses to update an app with an APK signed by another key, so uninstall the test build before installing a store build.

### Version and signing checks before building

`release/version.json` records marketing `1.0.0`, iOS build `1`, Android code `1` and protocol v1 only. The release scripts compare it with the nearest reachable `mobile-v*` tag to reject lower marketing versions, non-increasing build numbers and a raised protocol minimum, except when the minimum equals the new maximum: the bridge speaks one version, and a message shape change moves both bounds together. Fetch and inspect the relevant release tags; absence or an unreadable tag is treated by the script as no previous release.

The descriptor is **not wired into all native build inputs**: `app.config.ts` hardcodes `version: "1.0.0"` and does not set iOS `buildNumber` or Android `versionCode` from it. Confirm and fix native version configuration before release; a manifest copied from the descriptor cannot establish the values inside the binary. Inspect the signing identity of the built artifact as well.

### What the manifest promises

`verify-artifact.mts` inspects IPA/AAB/APK archive names and decompressed content for forbidden markers, rejects embedded dSYM bundles, and writes `dist/mobile/<marketingVersion>/release-manifest.json` only if its checks pass. The manifest records the checkout, descriptor, declared toolchain versions, available native lock hashes, generated-native hash, permission/data-practice source hashes, public signing fields and artifact SHA-256 values.

This is a provenance record with bounded checks. It does not establish correct binary version numbers, valid distribution signatures, all embedded permissions, 16 KiB native-library support or store acceptance. Some inputs can be absent or null, and declared toolchain fields are not a full inventory of the compiler run. Inspect the archive and signed package separately and retain that evidence. Signed archives are not expected to be byte-identical across runs.

Keep artifacts, symbols and manifests in encrypted offline release storage; `dist/` is ignored.

### Failure recovery

Run a failed gate directly for its full diagnostic. A dirty tracked worktree needs review in the release checkout; preserve unrelated work. A JDK failure needs a supported JDK on `JAVA_HOME` and `PATH`. Resolve the cause before retrying an archive or Gradle build. Keep the rejected candidate's identity and results; use new build numbers when candidate bytes change.

## Local check commands

Choose focused checks while editing; the complete release gate is separate:

```bash
pnpm -C apps/mobile test -- App.test.tsx compatibility.e2e.test.ts
pnpm -C apps/mobile run check-types
pnpm -C apps/mobile exec tsx scripts/assert-shell-boundary.mts
pnpm mobile:qa:validate apps/mobile/qa/results/ios-simulator.json apps/mobile/qa/results/android-emulator.json
```

These do not establish physical-device acceptance. Follow the [feasibility procedure](./mobile-feasibility.md), [release matrix](https://github.com/OpenMapX/openmapx/blob/main/apps/mobile/qa/release/matrix.md) and [store operations](./mobile-store-operations.md) before distribution.

Generated `ios/` and `android/` projects stay untracked. Release fixes belong in committed config, plugins, local modules, lock snapshots or scripts.

## What is never in the repository

Do not commit private signing keys, private certificates, provisioning profiles, keystores/passwords, store API keys, app-specific passwords, reviewer credentials or console exports containing personal/legal data. Public signing fingerprints and reviewed final artwork may be committed. Candidate screenshots, artifacts and symbols belong in ignored release storage.
