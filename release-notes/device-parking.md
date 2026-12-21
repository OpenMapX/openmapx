---
impacts: [breaking, migration, operator-action]
---

## What changes

Parking pins, notes and timers stay in the browser that saved them. Signing in still synchronizes vehicle profiles. Saving or moving a pin no longer requests an address. The parking API and its generated client operations are removed. New installations have no server storage for parking pins. Pre-beta pins do not transfer to devices.

The browser discards a saved navigation session if the account has changed or the session has no owner stamp. Running guidance continues through account changes. After a reload, resuming may require reconnecting to verify the account.

## Who is affected

People with parking saved in their accounts, people sharing a browser profile, operators and clients using `/api/parking` or `/api/parking/{id}`.

## Required action

Before retiring a pre-beta installation, check preservation obligations and tell users to record any server parking details they need. Remove parking calls from custom clients. Save needed pins again on the device where you use them and clear them before sharing that browser profile.
