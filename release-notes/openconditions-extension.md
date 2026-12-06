---
impacts: [breaking, operator-action]
---

## What changes

The built-in `openconditions` and `crowd-reports` integrations and the
`@openmapx/openconditions-contrib-client` package have been removed from
OpenMapX. OpenConditions is now delivered as an installable extension from the
extension store, carrying its own services, both integrations, shared
configuration and database grants.

Until the extension is installed, the road-conditions, traffic-flow and hazard
overlays show as unavailable, the EV charging, fuel, parking and camera
categories have no provider, and navigation approach and report prompts along
with their privacy notice are no longer shown.

OpenMapX no longer reads `OPENCONDITIONS_URL`,
`OPENCONDITIONS_OPERATOR_TOKEN`, `OPENCONDITIONS_CONTRIBUTIONS_URL` or
`OPENCONDITIONS_RELAY_TOKEN` from `infra/docker/.env`, and the
`/api/integrations/crowd-reports/*` routes are no longer built into the API
until the extension is installed. Existing `SERVICE_OPENCONDITIONS_INGEST_<KEY>`
entries in `infra/docker/.env` keep overriding the installed extension's
`openconditions-ingest` settings through the platform's generic
`SERVICE_<ID>_<KEY>` cascade.

## Who is affected

Every OpenMapX installation that used the built-in `openconditions` or
`crowd-reports` integrations, ran the OpenConditions services, or configured
`OPENCONDITIONS_*` or `SERVICE_OPENCONDITIONS_INGEST_*` variables in
`infra/docker/.env`.

Crowd reporters also start with a new browser reporting identity because
browser storage now lives under the installed extension's own storage prefix;
any previous key in `openmapx:crowd` stays in the browser until site data is
cleared.

## Required action

1. Set the instance up from scratch for this release (no in-place migration
   from the built-in integrations or previous `openconditions` schema is
   provided).
2. Remove `OPENCONDITIONS_URL`, `OPENCONDITIONS_OPERATOR_TOKEN`,
   `OPENCONDITIONS_CONTRIBUTIONS_URL` and `OPENCONDITIONS_RELAY_TOKEN` from
   `infra/docker/.env`. Do not delete `SERVICE_OPENCONDITIONS_INGEST_<KEY>`
   entries blindly: review them and keep any deployment overrides you still
   want applied to the installed `openconditions-ingest` service.
3. Install OpenConditions `0.9.0` from the extension store (Admin ->
   Extensions, or via the CLI preview and `--confirmation` flow in
   [Installing OpenConditions](../docs/docs/administration/community-extensions.md#installing-openconditions)),
   review and confirm its requested grants, and enter only the required
   `instanceId`. After the install, enter feed credentials as settings of the
   `openconditions-ingest` service in Admin -> Services (they are not install
   settings), and enable the optional heavy-ingest and federation services
   there as needed.
