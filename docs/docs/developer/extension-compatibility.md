---
title: Extension compatibility
description: "Protocol versions, SDK API reports, deprecation and upgrade behavior for installed extensions."
---

# Extension compatibility

The SDK packages follow semantic versioning tied to two extension protocols,
independent of the OpenMapX product version and your extension's release version:

| Requirement   | Covers                                                                                      |
| ------------- | ------------------------------------------------------------------------------------------- |
| `platform`    | Manifests and backend SDK contracts                                                         |
| `webPlatform` | Web SDK and major versions of shared browser libraries; required only with `frontend.entry` |

Write requirements as `major.minor`, such as `1.0`. The host must provide the
same major and at least the required minor. A React, MUI or MapLibre major
requires a `webPlatform` major. Additive SDK changes use minor versions;
breaking changes land only in a major and appear in release notes with a
migration note.

## Deprecation promise

A deprecated export keeps working for at least **two minor versions and six
months, whichever is longer**. Its declaration carries this JSDoc form:

```ts
/** @deprecated since 1.1 (2026-01-15); removable from 1.3 and after 2026-07-15. Use the replacement instead. */
```

The tag records the earliest removal version and date, not permission to break a
minor release. Removals still require a major. `openmapx-ext lint` reports
`deprecated-api` warnings with the symbol, deprecation version, earliest removal
version/date and replacement note; `--strict` turns them into errors.
`openmapx-ext build` prints deprecation warnings too.

## API reports

The committed reports are `packages/integration-sdk/api-report.json` and
`packages/web-sdk/api-report.json`. They describe the exported declarations and
deprecation metadata, and ship in the packages so the author CLI can inspect the
installed version. If an installed SDK lacks its report, `openmapx-ext lint --strict`
fails. Ordinary lint warns that deprecation checks for that SDK were skipped, and
so does `openmapx-ext build` when it scans TypeScript or JSX sources under `src/`.
Uninstalled SDKs are ignored, so backend-only projects
do not need to install the web SDK.

After changing any SDK export, run `pnpm api-report:generate` and inspect the
diff. `pnpm check-api-reports`, included in the policy checks, compares reports
and enforces the compatibility/deprecation rules. Do not remove an export before
deprecating it and satisfying both the version and date window.

## Platform upgrades

The update preflight lists installed extensions that the candidate release
cannot run by `platform` or `webPlatform`. For a channel build it reports
compatibility as unknown, because channel builds publish no protocol numbers.
The upgrade itself is not blocked. After upgrading, incompatible extensions are
disabled and an attention item explains why; data stays. Update to a compatible
extension version or uninstall it. A platform rollback leaves such an extension
disabled until an administrator enables it. See
[upgrading extensions](../install/upgrading.md#extensions-a-new-release-cannot-run).
