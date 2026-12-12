---
impacts: [security]
---

## What changes

Each email uses one consistent set of stored provider settings, including during credential rotation.

The administration API also rejects out-of-range log timestamps with HTTP 400 for both log stores.

## Who is affected

Administrators changing mail providers or credentials while mail is queued, and clients filtering administration logs by time.

## Required action

No configuration change is required. Save related settings together so they take effect together.
