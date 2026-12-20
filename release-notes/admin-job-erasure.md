---
impacts: [security]
---

## What changes

Completed administrative jobs lose their creator's account ID when the account is deleted. This applies to immediate configuration requests, off-host backup copies and extension settings reloads. Unfinished operations still prevent deletion.

## Who is affected

Administrators who request these jobs or delete accounts.

## Required action

No action is required. The database clears the creator when it deletes the account.
