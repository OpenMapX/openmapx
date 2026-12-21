---
impacts: [breaking, operator-action]
---

## What changes

Valhalla no longer defaults to Stadia Maps. OpenMapX skips unconfigured Valhalla routing and no longer probes Stadia. Without a height endpoint, `POST /api/elevation` returns 503. The server starts a fresh elevation cache for each endpoint. The web app shows the driving elevation control only when the API advertises `features.elevationSampling` in `/api/capabilities`. Walking and cycling can still use heights included in the route.

## Who is affected

Installations that relied on a key alone for directions, street isochrones or elevation, and clients that request elevation without a configured server.

## Required action

Update the API and web app together. Clients that strictly validate the older capabilities response must accept the new boolean field. Reload open browser tabs after upgrading.

Before upgrading, check routing provider order and disable any fallback that must not receive trips. Select the managed Valhalla service or set a compatible endpoint in Valhalla Routing. Check that any hosted agreement permits backend requests and server-side caching. Clear old credentials before switching servers.

Separate elevation sampling uses the managed service first. Setting `SERVICE_VALHALLA_BUILD_ELEVATION=false` disables sampling on that service without switching to another server. With no managed service, enable **Valhalla Routing** for supplier notices and set `VALHALLA_URL`. Use HTTPS for remote hosts. Plain HTTP is limited to localhost, loopback and literal private IP addresses. An explicit URL can receive full route geometry and the optional `VALHALLA_API_KEY`. Use the final base URL without credentials, a query string or a fragment. Elevation requests reject redirects. Apply the updated API service configuration and verify directions and elevation separately.
