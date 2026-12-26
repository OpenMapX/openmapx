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

`apps/mobile/package.json` declares `AGPL-3.0-or-later`. The repository's licensing decision keeps it under that licence while it links two AGPL packages: `@openmapx/i18n` for shell strings and cue formatting, and `@openmapx/navigation-session` for the trip itself. Shared `@openmapx/core` and `@openmapx/mobility-core` code is Apache-2.0, but that does not remove the constraint.

`expo-speech-recognition` 58.2.0 is a community dependency by jamsch under MIT. Prebuild creates `openmapx-notices.json` with the shell declaration, installed versions and licence texts for declared mobile runtime dependencies, bundled map and font packages and Material Icons. The archive must contain the same file. Before distribution, review additional transitive dependencies, native libraries and artwork in the shipping app and confirm that all applicable notices and source obligations are covered. The automated comparison covers only the listed inputs.

### Changing the shell licence

The intended Apache-2.0 shell requires a maintainer-approved licensing decision for `packages/i18n` and `packages/navigation-session`, with the necessary rights confirmed under the contribution terms. Until then, retain the mobile AGPL declaration and existing notices. Do not relabel the shell, omit notices or copy strings to conceal the dependency. See [Licensing](https://github.com/OpenMapX/openmapx/blob/main/LICENSING.md).

## The release pipeline

Use a dedicated clean checkout with frozen dependencies. Keep the environment the same for native generation, building and inspection. The following commands do not upload or publish anything.

### Rehearse locally without enrollment

Use the default development identifier and omit release credentials. The first command shows pending enrollment. The rehearsal disables debug signing for the generated release variant.

```bash
pnpm mobile:release:prepare --development
export OPENMAPX_UNSIGNED_REHEARSAL=1
pnpm -C apps/mobile run build:offline
pnpm mobile:prebuild:check --no-install
pnpm mobile:release:android --unsigned
```

This runs both native generations without installing pods. The resulting unsigned APK tests packaging and inspection. Permission differences are reported for review. A signed build blocks on those differences. Unset `OPENMAPX_UNSIGNED_REHEARSAL` before regenerating for ordinary development or a release.

### Build a store candidate

Complete [enrollment and association setup](./mobile-store-operations.md#verified-links). Set `OPENMAPX_APPLE_TEAM_ID` to the issued ten-character Team ID and `OPENMAPX_BUNDLETOOL_JAR` to the pinned bundletool JAR. Use separate build attempts for each platform.

```bash
export OPENMAPX_MOBILE_RELEASE=1
pnpm -C apps/mobile run build:offline
pnpm mobile:release:prepare --candidate
pnpm mobile:release:ios
pnpm mobile:release:android
```

Preparation checks signed-build inputs, rendered associations, mobile and native tests, types, Expo Doctor, clean native generation, the background bundle, permissions, compliance, shell boundaries and repository gates. It regenerates native projects and runs builds. `--skip-gates` checks prerequisites only and cannot bypass enrollment. The default preparation target is `--candidate`. With `--distributed`, the association checks require the live HTTPS responses.

### Prerequisites

| Input              | Required source or location                                                                             |
| ------------------ | ------------------------------------------------------------------------------------------------------- |
| Node and pnpm      | `.nvmrc`, root `packageManager`, `release/toolchains.json`                                              |
| iOS tooling        | Xcode 26.4 or newer; deployment target 16.4 in committed config                                         |
| Android tooling    | JDK 17 or 21 on `JAVA_HOME` and `PATH`, SDK 37 on `ANDROID_HOME`, Build Tools 37.0.0, bundletool 1.18.3 |
| Archive inspection | Python 3.9 or newer, plus platform signing and manifest tools                                           |
| Apple signing      | Correct team, local Keychain identity and provisioning profiles                                         |
| Android signing    | External properties file, default `~/.openmapx/android-release.properties`                              |
| Disk               | Space for two clean native generations, archives, bundles and symbols                                   |

The Android properties file must deny group/other access. Use mode `0600`:

```properties
storeFile=/absolute/path/to/openmapx-upload.jks
storePassword=REPLACE_LOCALLY
keyAlias=openmapx-upload
keyPassword=REPLACE_LOCALLY
```

Keep it outside the repository. `OPENMAPX_ANDROID_SIGNING_PROPERTIES` overrides its path. The script copies it into the ignored generated Android directory as `release-signing.properties` and removes that copy when Gradle exits. If interrupted, securely remove any stale copy before retrying. Never pass passwords as command arguments.

A release prebuild signs the release build type from that copy. It never falls back to the template's `debug.keystore`, whose password is public, so a release built without the file is unsigned. A development build's release variant keeps the debug key.

The script builds a signed AAB by default. `--apk` builds a signed APK instead, to install directly on a test phone. `--unsigned` builds an unsigned APK as a tooling rehearsal. Neither APK is a store candidate.

For a direct install, point the signing properties at a separate local test key and set `OPENMAPX_ANDROID_TEST_SHA256` to its certificate SHA-256. Use `pnpm mobile:release:android --apk` after generating the project with release signing enabled. Android refuses to update an app with an APK signed by another key, so uninstall the test build before installing a store build.

### Version and signing checks before building

Edit `apps/mobile/release/version.json`. Both platforms use `marketingVersion`, and `androidVersionName` must match it. Increment `androidVersionCode` for every candidate and `iosBuildNumber` for every build of the same version. Both protocol bounds must match the runtime bridge. Fetch and inspect the relevant `mobile-v*` tags. Preparation compares the nearest reachable tag and treats a missing or unreadable tag as no previous release.

### What the manifest promises

Each attempt creates `dist/mobile/<commit>/<platform>/<counter>/<kind>/<attempt>/` exclusively. It contains one artifact and a read-only `receipt.json`. The build records the clean commit, dependency lock hashes, tool versions, normalized generated native hash, permission and privacy source hashes, packaged permissions, notices, public signing identities, target and artifact digest. Native lock snapshots are included when present. Keep the receipt digest from the build log separately in trusted release records. A receipt beside an artifact does not authenticate itself.

Use the absolute receipt path and trusted digest printed by the build. Verify each attempt separately. If you move an attempt, copy the receipt as a regular file. The verifier rejects symbolic links and receipts with multiple hard links. For a rehearsal or direct test, omit `--candidate`.

```bash
pnpm mobile:release:verify --receipt "$RECEIPT" --sha256 "$RECEIPT_SHA256" --candidate
```

The verifier reads the existing receipt and inspects the actual bytes. It rejects unexpected files, invalid archives, forbidden content, embedded dSYMs, missing tools and mismatched versions, identifiers, origins, protocol, commit, permissions, notices or signing evidence. APK checks use `aapt2` and `apksigner`. Bundle checks use bundletool, `jarsigner` and `keytool`. IPA checks use `plutil` and `codesign` for the application, team and entitlements. Missing evidence blocks the requested target. Do not copy old binaries into a new attempt.

After store processing, keep the delivered IPA or Android base APK outside the attempt directory. Inspect it alongside the original upload and check both served association files against the enrolled identities.

```bash
pnpm mobile:release:verify --receipt "$RECEIPT" --sha256 "$RECEIPT_SHA256" --distributed "$DELIVERED_FILE"
```

Record both hashes in the [qualification report](https://github.com/OpenMapX/openmapx/blob/main/apps/mobile/qa/release/matrix.md). Google signs the delivered APK with the Play app-signing key. The upload key signs only the AAB. If a delivered package cannot be obtained or inspected, leave distribution qualification open. Test actual links and the installed app on devices. These checks cannot establish store acceptance, native library page-size compatibility, device performance or complete coverage of every compiler input.

Keep artifacts, symbols and receipts in encrypted offline release storage. `dist/` is ignored.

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
