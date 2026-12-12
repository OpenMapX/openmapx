---
impacts: [security]
---

## What changes

Each email uses one consistent set of stored provider settings, including during credential rotation. If a stored credential cannot be decrypted, the authentication mail warning identifies the selected provider without exposing credentials.

Both log stores accept timestamps through the maximum JavaScript date, including years beyond 9999. The administration API returns HTTP 400 for out-of-range timestamps.

## Who is affected

Administrators changing mail providers or credentials while mail is queued, and clients filtering administration logs by time.

## Required action

No configuration change is required. Save related settings together so they take effect together.
