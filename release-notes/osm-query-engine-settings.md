---
impacts: [migration]
---

## What changes

OpenMapX tries enabled OSM query engines in the order set by `osmQuery.primaryEngine`. **Allow public Overpass API** (`osmQuery.allowPublicOverpass`) is on by default. When no engine is enabled or can answer, queries may send map areas and search terms to overpass-api.de and overpass.kumi.systems. The regenerated baseline accepts both setting keys.

## Who is affected

Public access remains available by default on installations without a local engine. Operators with a self-hosted engine can now also reach the public services during outages. No API migration has been released yet.

## Required action

To block both public hosts, turn off **Allow public Overpass API** under **Settings → Map → OSM queries** or set `OSM_QUERY_ALLOW_PUBLIC_OVERPASS=false`. Without a local engine, a non-public `OVERPASS_URL` still works. Otherwise OSM queries become unavailable.

Recreate development databases created from an earlier baseline.
