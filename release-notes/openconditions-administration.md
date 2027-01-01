---
impacts: [breaking, migration, security, operator-action]
---

## What changes

**Admin → Data → OpenConditions** controls the OpenConditions service installed on this server: which feeds it polls and under which terms, provider credentials and logins, importer releases, costs and limits. Every change shows a review first and is recorded with the administrator and a reason. Remote servers can't be administered here.

OpenMapX creates a token for the service's administration API in `infra/docker/secrets/conditions-administration-token` and opens port 4101 of the ingest container on the network the API shares with extensions. Whoever holds the token controls the OpenConditions instance. The token is mounted into the API alone, and the browser never receives it. Extension code runs in the API process, so install only extensions you trust.

OpenConditions releases after 0.12.0 poll no feed until you approve it. The settings that listed feeds, set a feeds directory or named a remote catalogue no longer exist, and keys no longer have to be set as service variables. Traffic tiles and coverage follow the database objects and poll results of those releases.

The audit log has new actions for these changes. They are part of the two baseline migrations, which were generated again.

## Who is affected

Operators who run OpenConditions locally, and every database created by an earlier development build. No released installation exists.

## Required action

Install with an empty database, as for the other changes to the baseline. Render the configuration and start the API and the ingest service, so that both receive the token. Update OpenConditions to a release after 0.12.0 and approve the feeds you want. Nothing is polled until you do. Remove these settings from `infra/docker/.env`, each with the prefix `SERVICE_OPENCONDITIONS_INGEST_` or `SERVICE_OPENCONDITIONS_INGEST_HEAVY_`: `OPENCONDITIONS_INGEST_FEEDS`, `OPENCONDITIONS_INGEST_FEEDS_EXCLUDE`, `OPENCONDITIONS_HEAVY_FEEDS`, `OPENCONDITIONS_FEEDS_DIR`, `OPENCONDITIONS_FEEDS_REMOTE_URL` and `OPENCONDITIONS_FEEDS_REMOTE_ENABLED`.

Keep each provider account's credentials either on the page or in `infra/docker/.env`. If both supply values, the service uses neither.
