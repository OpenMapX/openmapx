---
impacts: [breaking, operator-action]
---

## What changes

The built-in `openconditions` and `crowd-reports` integrations and the
`@openmapx/openconditions-contrib-client` package have been removed from
OpenMapX. OpenConditions is now delivered as an installable extension from the
extension store, carrying its own services, both integrations, shared
configuration and database grants.

OpenMapX no longer reads `OPENCONDITIONS_URL`,
`OPENCONDITIONS_OPERATOR_TOKEN`, `OPENCONDITIONS_CONTRIBUTIONS_URL`,
`OPENCONDITIONS_RELAY_TOKEN` or `SERVICE_OPENCONDITIONS_INGEST_*` from
`infra/docker/.env`, and the `/api/integrations/crowd-reports/*` routes are no
longer built into the API until the extension is installed.

## Who is affected

Every OpenMapX installation that used the built-in `openconditions` or
`crowd-reports` integrations, ran the OpenConditions services, or configured
`OPENCONDITIONS_*` variables in `infra/docker/.env`.

Crowd reporters also start with a new browser reporting identity because
browser storage now lives under the installed extension's own storage prefix;
any previous key in `openmapx:crowd` stays in the browser until site data is
cleared.

## Required action

1. Set the instance up from scratch for this release (no in-place migration
   from the built-in integrations or previous `openconditions` schema is
   provided).
2. Remove all `OPENCONDITIONS_*` and `SERVICE_OPENCONDITIONS_INGEST_*` entries
   from `infra/docker/.env`.
3. Install OpenConditions `0.9.0` from the extension store (Admin ->
   Extensions, or `openmapx extensions install openconditions`), review and
   confirm its requested grants, and provide optional feed credentials or
   enable the optional heavy-ingest and federation services from Admin ->
   Services as needed.
