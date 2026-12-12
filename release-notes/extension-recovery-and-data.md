---
impacts: [security, operator-action]
---

## What changes

Rolling back an extension update gracefully stops a deselected service's container before removal and logs the volumes it kept. Removing extension data also deletes anonymous volumes recorded when the operations agent removed the extension's containers. A kept uninstall leaves those volumes available for later purge.

A service with unreadable database role state is omitted from Compose until its credentials are repaired. A failed uninstall refreshes advisory notices. Revocation requests time out after five seconds and retain the last known denials on failure.

## Who is affected

Operators running community extensions with services or using the extension store.

## Required action

Check the configuration warning for the affected role file, restore its ownership and mode or provision the role again, then reapply the configuration. Volumes detached before the agent recorded their ownership require manual review.
