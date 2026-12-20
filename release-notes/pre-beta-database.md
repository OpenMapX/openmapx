---
impacts: [breaking, migration]
---

## What changes

The administrator audit API accepts only actions and target types that OpenMapX writes. The Data Manager job trigger list no longer includes `agent`. Host update checks run outside the administrative job queue. The database no longer stores obsolete update keys or legacy privacy case digests. Extension inventory requires the host installation record and no longer attributes installations to an account. Standalone integrations retain their provenance in the host store. Service configuration comes from the host, service manifests and extension settings. The unused service configuration and secret tables are removed. List shares store UUID targets. Deleting a list leaves its shared snapshots available. Verified privacy cases must record the verification method, and settled configuration fences must record their outcome. The attention item for missing or stale host readings now uses `host-status-stale`.

## Who is affected

Developers running pre-release databases and clients that filter the administrator audit log or display Data Manager jobs.

## Required action

Use `host-status-stale` for host status alerts. Regenerate clients from the current OpenAPI document. Remove saved audit filters for `job.recovery.retry`, `compose.render`, `dawarich.oidc_secret.rotate`, `dawarich.provision`, `platform.configuration.save`, `release.clear`, `service.credential.delete`, `service.credential.set`, `service.health.check`, `service.log.read`, `system.update.check` and `transit.credential.update`, and for the removed targets `configuration`, `service`, `platform`, `release` and `transit_credential`.

Start with an empty database. Back up any pre-release data you need before rebuilding. These migrations do not convert existing installations.
