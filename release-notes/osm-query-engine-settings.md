---
impacts: [migration]
---

## What changes

OpenMapX tries enabled OSM query engines in the order set by `osmQuery.primaryEngine`. **Allow public Overpass API** (`osmQuery.allowPublicOverpass`) is on by default. When no engine is enabled or can answer, queries may send map areas and search terms to overpass-api.de and overpass.kumi.systems. The regenerated baseline accepts both setting keys.

## Who is affected

Public access remains available by default on installations without a local engine. Operators with a self-hosted engine can now also reach the public services during outages. No API migration has been released yet.

The existing `platform-service:overpass` grant now sets the service's `OVERPASS_URL` to the preferred local built-in, overriding saved and environment values. This affects both OpenConditions ingest services. Without a local engine, their OSM queries fail locally even when the API can query public hosts.

## Required action

To block both public hosts, turn off **Allow public Overpass API** under **Settings → Map → OSM queries** or set `OSM_QUERY_ALLOW_PUBLIC_OVERPASS=false`. Without a local engine, a non-public `OVERPASS_URL` still works. Otherwise OSM queries become unavailable.

Recreate development databases created from an earlier baseline.

Apply changes to existing regol-server and ingest containers. For OpenConditions 0.9.0, allow the chosen hostname (`openmapx-regol-server` or `openmapx-overpass`) in each ingest service's `OPENCONDITIONS_EGRESS_ALLOWED_HOSTS` first. Reapply ingest whenever you switch engines and verify a feed in your coverage area.
