---
impacts: [breaking]
---

## What changes

`POST /api/integrations/routing/directions/ev` accepts exactly one start and one destination. A request with stops on the way is answered with `400`. Before, the server planned the trip without these stops and did not say so.

## Who is affected

People whose own programs ask OpenMapX for electric vehicle routes with more than two `waypoints`. The web and phone apps never send any stops with an electric vehicle.

## Required action

Send two `waypoints` per request. For a trip with stops, ask for each part on its own, and use the charge on arrival of one part as `socStartPct` of the next. Installations need no action.
