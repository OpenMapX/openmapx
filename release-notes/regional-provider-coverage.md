---
impacts: [breaking, operator-action]
---

## What changes

Directions and transit requests outside a known local region can reach the next enabled provider even when the regional engine is healthy. A covered regional answer with no route or no stops ends the search. If no other engine answers an out-of-area request, the regional answer is marked incomplete.

## Who is affected

Operators using regional Valhalla, OSRM or MOTIS, and extension authors who provide regional routes or transit data. Transit stop and vehicle map requests use the first eligible answer instead of combining providers.

## Required action

Review provider order before upgrading. Disable providers that must never receive waypoints or map bounds. Turn off `hostedRuntimeFallback` in `transit-motis` to exclude Transitous from transit requests. Keep the routing graph aligned with the current OSM extract. MOTIS uses the street extract in its active slot.

Extension authors can implement the optional `RoutingProvider.getCoverage()` or `TransitProvider.getCoverage()` to return regional boundaries. Return an empty result only when the request succeeded. Throw on failure so the next provider can answer. Consumers should check `DirectionsResult.partial === "area"`, the same field on multi-stop transit plans, or `freshness.isPartial` on transit envelopes before treating an answer as complete.
