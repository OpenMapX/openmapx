---
impacts: [migration]
---

## What changes

Tachyon 0.2.6 reads both v3 and v4 indexes. New builds and prebuilt downloads use v4.

## Who is affected

Operators running local Tachyon who refresh their index files.

## Required action

Existing v3 files work without a rebuild. Upgrade the running service before installing v4 files. Keep a separate copy of v3 indexes if you may downgrade. Restore them and move all v4 indexes out of the service directory before starting 0.1.29.
