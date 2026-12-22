---
impacts: [operator-action]
---

## What changes

Automatic geographic backup now requires evidence from the running router or regional tile server. Downloading a different region cannot authorize a transfer. OSRM, BRouter and the current OSM query engines cannot confirm their loaded boundaries. An eligible engine with unknown coverage blocks geographic backup. Explicit hosted primary and outage settings remain separate.

## Who is affected

Operators using hosted directions, place search or vector tiles outside a local region, including installations with transferred or older builds.

## Required action

Keep existing data available for recovery. To use geographic backup, record every regional input with `openmapx data download osm <region>`, then follow the stopped-service instructions to activate managed Valhalla or rebuild and link regional tiles. Verify a local route and the loaded archive before enabling backup. Restart the affected services and reload the map. A restored or transferred build needs a new local serving check. Leave hosted access disabled if coordinates, search terms or viewed areas must stay local.
