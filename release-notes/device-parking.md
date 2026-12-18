---
impacts: [breaking, migration, operator-action]
---

## What changes

Parking pins, notes and timers stay in the browser that saved them. Signing in still synchronizes vehicle profiles. Saving or moving a pin no longer requests an address. The parking API and its generated client operations are removed. Migration `0027_device_parking` drops `parked_location`. Existing server records are deleted without being copied to devices.

The browser discards a saved navigation session if the account has changed or the session has no owner stamp. Running guidance continues through account changes. After a reload, resuming may require reconnecting to verify the account.

## Who is affected

People with parking saved in their accounts, people sharing a browser profile, operators and clients using `/api/parking` or `/api/parking/{id}`.

## Required action

Before upgrading, tell users to record any server parking details they need. Check preservation obligations and back up the database before applying the migration. Upgrade the application and API together. Remove parking calls from custom clients. Save needed pins again on the device where you use them and clear them before sharing that browser profile.
