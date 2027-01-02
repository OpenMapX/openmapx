---
impacts: [breaking, migration, security, operator-action]
---

## What changes

**Admin → Data → OpenConditions** controls the OpenConditions service installed on this server: which feeds it polls and under which terms, provider credentials and logins, importer releases, costs and limits. Changes of feeds, limits and importers show a review first, with every stored value before and after. If the review lists **Uncertain costs**, select fewer feeds or outputs, or accept the risks separately. **Decisions** shows which risks you accepted. Pausing, resuming, denying, credentials and repairs ask for a confirmation instead. Each decision is recorded with the administrator and a reason. Remote servers can't be administered here.

**Status** tells feeds that go on by themselves from feeds that need you. A feed stopped by a limit shows by how much it is over and what helps. An open feed also shows each publisher address and the sources left out for their licence. For that OpenMapX reads the service's ordinary status on port 4100, without the token.

OpenMapX creates a token for the service's administration API in `infra/docker/secrets/conditions-administration-token` and opens port 4101 of the ingest container on the network the API shares with extensions. Whoever holds the token controls the OpenConditions instance. The token is mounted into the API alone, and the browser never receives it. Extension code runs in the API process, so install only extensions you trust.

OpenConditions releases after 0.12.0 poll no feed until you approve it. Keys no longer have to be set as service variables. Traffic tiles and coverage follow the database objects and poll results of those releases.

`openmapx backup restore` stops database clients identified in the Compose configuration, including those of extensions and your own overrides, and `--leave-stopped` keeps all of them stopped. OpenConditions holds itself after a restore until you confirm that later denials, revocations and erasures have been repeated.

Martin disables caching for traffic tiles. New OpenConditions lookups bypass the shared answer cache. Travel-time areas made with live traffic are kept for 30 seconds instead of an hour. Already displayed maps, images and directions can persist after a withdrawal. Refresh the map and request a new route before checking the result.

The audit log has new actions for these changes. They are part of the two baseline migrations, which were generated again.

## Who is affected

Operators who run OpenConditions locally, operators who restore backups, and every database created by an earlier development build. No released installation exists.

## Required action

1. Install with an empty database, as for the other changes to the baseline. Render the configuration and start the API and the ingest service, so that both receive the token.
2. [Move OpenConditions on](https://docs.openmapx.org/guides/openconditions/#first-release) to a release after 0.12.0. It needs an empty database as well. Approve the feeds you want. Nothing is polled until you do.
3. Remove these six settings from `infra/docker/.env`, each with the prefix `SERVICE_OPENCONDITIONS_INGEST_` and, if you use the second process, `SERVICE_OPENCONDITIONS_INGEST_HEAVY_`. They no longer exist and have no effect.
   - `OPENCONDITIONS_INGEST_FEEDS` and `OPENCONDITIONS_INGEST_FEEDS_EXCLUDE`. Choose feeds on the page.
   - `OPENCONDITIONS_FEEDS_REMOTE_URL` and `OPENCONDITIONS_FEEDS_REMOTE_ENABLED`. Feeds come with the importer release.
   - `OVERPASS_URL`. Use `OVERPASS_URLS` to set the endpoints.
   - `OPENCONDITIONS_PARSE_HEAP_MB`. Set `OPENCONDITIONS_IMPORTER_MEMORY_MB` if the default of 35% of the container's memory doesn't fit.
4. Keep each provider account's credentials either on the page or in `infra/docker/.env`. If both supply values, the service uses neither.
5. If a script calls `openmapx backup restore`, check that it may stop the additional services.
6. If you replace Martin's configuration with an override, add `cache: disable` under `functions.segment_flow` there. Otherwise Martin goes on serving tiles that were taken back.
