---
impacts: [operator-action]
---

## What changes

The service inventory counts unverified containers separately. A stack start
applies the current configuration to ordinary services before starting them.
The host reports integrations that failed to load and unavailable geocoding
selections. Reload waits up to ten seconds per shutdown handler. Isochrones
share the routing engine request budget.

Update checks hide previous errors while checking and keep existing warnings
when checks are delayed. Retried update requests reuse the original job.
Backup listings skip deleted entries and refresh retention after invalidation.
The initialization hint includes the macOS and Linux socket group commands.

## Who is affected

Administrators of self-hosted deployments and clients of the isochrone endpoint.

## Required action

No migration is needed. Check provider selection if a geocoding warning appears.
Clients receiving HTTP 429 should wait for the interval in `Retry-After`.
