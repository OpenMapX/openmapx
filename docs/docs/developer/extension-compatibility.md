---
title: Extension compatibility
description: "What extension developers can rely on during beta, where breaking SDK changes are announced and how upgrades treat installed extensions."
---

# Extension compatibility

OpenMapX is in beta. The extension APIs, `@openmapx/integration-sdk` and `@openmapx/web-sdk` can still change in ways that break your extension. Every such change is announced in the release notes with what to change. Stable compatibility guarantees start with the first stable release.

## What you can rely on during beta

Your manifest declares the extension protocols it needs:

| Requirement   | Covers                                                                                      |
| ------------- | ------------------------------------------------------------------------------------------- |
| `platform`    | Manifests and backend SDK contracts                                                         |
| `webPlatform` | Web SDK and major versions of shared browser libraries; required only with `frontend.entry` |

Write requirements as `major.minor`, such as `1.0`. The host loads an extension only when it provides the same major and at least the required minor. A React, MUI or MapLibre major raises the `webPlatform` major. The SDK package major matches its protocol major.

A breaking SDK change can land in any beta release without raising a protocol major. An extension that still passes the protocol check can therefore fail to build or behave differently after an update. Rebuild and test your extension against each new release and read its notes first.

<span id="deprecation-promise" />

When a replacement can live beside the old export, the old one is marked deprecated and `openmapx-ext lint` warns about it. During beta there is no minimum period before a deprecated export is removed.

An extension update must keep each existing setting key’s `generated` flag and owner. Admin manages settings that target only integrations. The host manages any key that targets a service or platform capability, including a key shared with an integration. You can change targets within the same ownership class. To change the owner or start or stop generating a value, introduce a new key. If you need the old value, read both keys in a transition release.

## Where breaking changes are announced

Each page in the **Releases** section of this documentation lists breaking changes with the extensions they affect and the required action. Changes not yet released wait as fragments in [`release-notes/`](https://github.com/OpenMapX/openmapx/tree/main/release-notes) on GitHub.

<span id="api-reports" />

Each SDK package ships an `api-report.json` that records its exported declarations. Compare the reports of two versions to see every addition, removal and signature change between them.

## Changing an SDK export

After changing anything an SDK package exports, run `pnpm api-report:generate` and review the report diff. `pnpm check-api-reports`, part of `pnpm check:policy`, fails while a committed report is out of date. With `OPENMAPX_POLICY_BASE` set, it also lists the breaking changes since that base.

A change is breaking when it removes an export or member, changes a signature, kind or modifier, or adds a required member to an interface that extensions implement. Interfaces tagged `@hostImplemented` are built by the host, so new required members there are not breaking. For a breaking change, commit a [release-notes fragment](https://github.com/OpenMapX/openmapx/blob/main/release-notes/README.md) with `impacts: [breaking]` and declare `Product impact: breaking` in the pull request. Name the affected exports, say which extensions are affected and give the code change they need. `pnpm check-release-information` refuses a breaking report change without that fragment. Additions need no fragment.

To deprecate an export before removing it, use this JSDoc form. The versions and date state the planned removal:

```ts
/** @deprecated since 1.1 (2026-01-15); removable from 1.3 and after 2026-07-15. Use the replacement instead. */
```

`openmapx-ext lint` reports `deprecated-api` warnings with the symbol, planned removal and replacement note, and `--strict` turns them into errors. `openmapx-ext build` prints deprecation warnings too. If an installed SDK lacks its report, `openmapx-ext lint --strict` fails, while ordinary lint and `openmapx-ext build` warn that deprecation checks for that SDK were skipped. Uninstalled SDKs are ignored, so backend-only projects do not need the web SDK.

## At the stable release

The stable release will define which SDK changes require a new protocol major and how long deprecated exports keep working. Until then, rely on the release notes.

## Platform upgrades

The update preflight lists installed extensions that the candidate release cannot run by `platform` or `webPlatform`. For a channel build it reports compatibility as unknown, because channel builds publish no protocol numbers. The upgrade itself is not blocked. After upgrading, the API leaves the integrations of an incompatible extension unloaded and raises a critical attention item that names `openmapx ext disable <id>`; its services keep running and data stays. The host operator disables it, then updates to a compatible extension version or uninstalls it. A disabled extension stays disabled after a platform rollback until the host operator runs `openmapx ext enable <id>`. See [upgrading extensions](../install/upgrading.md#extensions-a-new-release-cannot-run).
