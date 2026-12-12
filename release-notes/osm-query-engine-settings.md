---
impacts: [breaking, migration, operator-action]
---

## What changes

OpenMapX tries enabled OSM engines in the order set by `osmQuery.primaryEngine`. **Allow public Overpass API** (`osmQuery.allowPublicOverpass`) defaults to on. If local engines are absent or unavailable, queries can reach overpass-api.de and then overpass.kumi.systems. Migration `0005_osm_query_settings` adds both keys to the database constraint on system settings.

## Who is affected

The `platform-service:overpass` grant overrides saved and environment URLs on both OpenConditions ingest services. It supplies enabled built-in engines and, when allowed, public fallback. Public requests can include map areas, search terms, import bounds or sensor coordinates. Without any permitted destination, ingest queries fail locally. OpenConditions 0.10.0 uses the full list in order.

The built-in service reserves the ID `regol-server`. Extensions using that ID must rename it.

## Required action

To keep the API’s Overpass client from querying either public host, turn off **Allow public Overpass API** under **Settings → Map → OSM queries** or set `OSM_QUERY_ALLOW_PUBLIC_OVERPASS=false`. Apply changes to existing regol-server containers and both enabled ingest workers. Reapply ingest after changing engines or public access. Until then workers keep their previous destinations.

After upgrading OpenConditions from 0.9.0 to 0.10.0, remove any `openmapx-regol-server` or `openmapx-overpass` entry added to `OPENCONDITIONS_EGRESS_ALLOWED_HOSTS` solely for the old workaround. The grant covers the local interpreter endpoints. Apply changes to each enabled worker and verify a feed inside the extract.

The API applies the migration on startup. Only development databases built from a different, unreleased baseline need to be recreated.
