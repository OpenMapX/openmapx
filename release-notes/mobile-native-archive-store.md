---
impacts: [breaking]
---

## What changes

The installed phone app now stores offline map packages, package records and required glyph assets natively per selected server (outside WebView storage and excluded from cloud backups) via new `archive.*` bridge commands, raising the mobile bridge protocol version from 2 to 3. Native code verifies archive byte lengths and SHA-256 digests on finalize and open and excludes truncated or bit-flipped files.

## Who is affected

People using development or test builds of the installed iOS or Android app and operators deploying matching web and mobile builds.

## Required action

Ship the updated web build and rebuilt native mobile apps together. Existing mobile builds speaking protocol version 2 will show the update prompt against a version 3 server until updated. Previously downloaded offline packages stored in WebView IndexedDB/OPFS inside older phone builds are not migrated automatically and must be downloaded again after upgrading.
