---
impacts: [migration]
---

## What changes

Tachyon 0.2.10 reads both v3 and v4 indexes. New builds and prebuilt downloads use v4. On an empty installation, `openmapx data tachyon download` defaults to worldwide coverage (about 11 GB). With existing indexes it refreshes only those files. Use `--dry-run` to preview the download size.

## Who is affected

Operators installing local Tachyon or refreshing its index files.

## Required action

Existing v3 files work without a rebuild. Upgrade the running service before installing v4 files. Keep a separate copy of v3 indexes if you may downgrade. Restore them and move all v4 indexes out of the service directory before starting 0.1.29.
