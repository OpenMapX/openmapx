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

If you installed the `0.9.0` store extension, keep your database, instance ID
and secrets. When [updating to 0.10.0](https://github.com/OpenConditions/openconditions/releases/tag/v0.10.0),
approve the new `openconditions_federation` database role. Start the updated
ingest service and let it apply the migrations before enabling federation.

If you are moving from the built-in integrations, follow these steps.

1. Set the instance up from scratch. There is no in-place migration from the
   built-in integrations or their database schema.
2. Remove `OPENCONDITIONS_URL`, `OPENCONDITIONS_OPERATOR_TOKEN`,
   `OPENCONDITIONS_CONTRIBUTIONS_URL` and `OPENCONDITIONS_RELAY_TOKEN` from
   `infra/docker/.env`. Do not delete `SERVICE_OPENCONDITIONS_INGEST_<KEY>`
   entries blindly: review them and keep any deployment overrides you still
   want applied to the installed `openconditions-ingest` service.
3. Install OpenConditions `0.10.0` from the extension store (Admin ->
   Extensions, or via the CLI preview and `--confirmation` flow in
   [Installing OpenConditions](../docs/docs/administration/community-extensions.md#installing-openconditions)),
   review and confirm its requested grants, and enter only the required
   `instanceId`. After the install, enter feed credentials as settings of the
   `openconditions-ingest` service in Admin -> Services (they are not install
   settings), and enable the optional heavy-ingest and federation services
   there as needed.
