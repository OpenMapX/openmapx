---
title: Configure routing
description: Select a hosted or local routing provider, prepare Valhalla, OSRM or BRouter, and test directions.
---

# Configure routing

Choose a provider for the travel modes you need. A single Valhalla service can handle all the ground modes below. Add another engine only for a specific need.

| Provider                                     | Modes                                                            | Without a local service or custom endpoint |
| -------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------ |
| [Valhalla](#valhalla)                        | Driving, motorcycle, cycling and walking, including timed routes | No automatic public endpoint               |
| [OSRM](#osrm)                                | Regional driving                                                 | Limited public demo                        |
| [BRouter](#optional-brouter-bicycle-routing) | Cycling with bicycle-specific preferences                        | No automatic public endpoint               |

In **Admin → Integrations**, open `routing-valhalla`, `routing-osrm` or `routing-brouter`. For a hosted service, check the endpoint and credentials there. For local routing, prepare the service below, then [apply the selection](#verifying-the-engine).

**Routing → Configuration → Provider order** defaults to BRouter, Valhalla, then OSRM. Only compatible providers can answer. Without a managed service or an explicit endpoint, OpenMapX shows Valhalla as **Unconfigured** and skips it. A key alone does not enable routing. A later provider can receive start and end coordinates, intermediate stops, travel mode and time if the preferred provider cannot serve a route. Disable [providers](../administration/integrations-administration.md) that must never receive requests.

For managed Valhalla and OSRM, OpenMapX checks the [current extract boundary](./osm-data-queries.md#coverage-of-the-local-extract). Keep the road graph and the extract in the OSM data directory in sync. The API checks the recorded boundary every ten minutes. It cannot verify which graph a running engine loaded. Custom endpoints and engines without a known boundary keep their usual order.

Every waypoint and the straight line between each pair of consecutive waypoints must fit inside the boundary. A route can cross a border even with both ends inside. OpenMapX tries the next compatible provider first in that case, just as it does for a trip entirely outside the region. Only if no other provider answers does it use the regional result, marked `partial: "area"` in the API. Inside the boundary, a valid “no route” ends the search. An engine failure still allows fallback. After a timeout, a connection outage or a server error, the [provider circuit breaker](../administration/monitoring.md#transit-provider-health) skips that integration for five minutes before allowing one retry.

A local router only handles the route calculation. Requests for alerts, junctions and landmarks can still send route bounds or points to public Overpass servers. [Check OSM query settings](./osm-data-queries.md#engine-order-and-public-requests) before planning private trips.

## Limit hosted requests {/* #engine-request-budgets */}

Before using a hosted engine, check that your agreement allows OpenMapX to send requests through its API and cache results on the server. Remove saved credentials before changing endpoints. The [OSRM demo policy](https://github.com/Project-OSRM/osrm-backend/wiki/Demo-server) restricts use to reasonable, non-commercial requests at most once per second. Use your own engine or a contracted endpoint for sustained traffic.

Routing's `providerRequestsPerMinute` and `providerRequestsPerDay` apply to each engine across all clients. The defaults are 3,000 and 500,000. The `router.project-osrm.org` adapter caps these at 60 and 10,000 respectively. A per-minute limit cannot guarantee one-second spacing. Set budgets for your plan and monitor usage at the provider.

## Valhalla

For a remote engine, [configure the endpoint](../install/configuration.md#backend-endpoint-overrides) in **Valhalla Routing → Configuration**. This sends directions and street isochrone requests to that server. Separate elevation sampling can send the full route geometry, including routes from other providers. It uses the managed service first. With no managed service, remote sampling requires **Valhalla Routing** to be enabled and `VALHALLA_URL` to be set. Leave both servers unset to skip sampling.

Run the commands from your [installation](../install/getting-started.md) directory on the Docker host. Choose an [OpenStreetMap extract](../install/preparing-data.md) that covers the entire journey. You can reuse an existing extract. Check [capacity](../install/requirements.md) before considering `planet`.

```bash
openmapx data download osm europe/germany
openmapx services enable valhalla
openmapx services start valhalla
openmapx services logs valhalla --follow
```

On first start Valhalla builds routing tiles, elevation, administrative boundaries and time zones. Preparation can take hours. After it finishes, leave the log view and request a route in your region.

```bash
curl -fsS http://127.0.0.1:8002/status
curl -fsS http://127.0.0.1:8002/route \
  -H 'Content-Type: application/json' \
  -d '{"locations":[{"lat":52.52,"lon":13.405},{"lat":48.137,"lon":11.575}],"costing":"auto"}'
```

Look for a route summary under `trip.summary`. For other modes try `bicycle` or `pedestrian` with closer points. The bundled configuration limits driving to 5,000 km and 20 locations, cycling to 500 km and walking to 250 km.

To change those limits, use a [service file override](../install/managing-services.md#service-file-overrides) for `valhalla/config/valhalla.json`. The container uses a writable copy. Turning off `SERVICE_VALHALLA_BUILD_ELEVATION` removes the data needed for local elevation profiles. To refresh, download the new extract and run `openmapx data link`, or use `openmapx data update` for the whole stack.

Run `openmapx check` to see which linked files Valhalla built from. A changed input needs a restart. Schedule downtime for `openmapx services restart valhalla`. At startup the managed service rebuilds the graph and its tile archive when a linked file changes, even under the same name. The first start with no recorded build also rebuilds from any linked PBFs. This can take hours. Leave `SERVICE_VALHALLA_USE_TILES_IGNORE_PBF` off unless you manage tiles separately. With that option enabled, verify the tile source yourself.

After the engine is ready, run `openmapx check` again and verify a route. If a link changed during the build, repeat the restart with stable inputs.

## OSRM

OSRM requires a graph build before startup. The managed build uses the image's `/opt/car.lua` and refuses `planet.osm.pbf` and inputs over 50 billion bytes.

By default, OSRM memory-maps the graph to reduce RAM use. The first route in an area can take longer while the system reads graph data from disk. Keep the graph on fast local storage. To load the graph into RAM at startup instead, set `SERVICE_OSRM_MMAP=false` in `infra/docker/.env`. Remove the override to restore memory mapping. Apply either change with `openmapx services start osrm`. You can reuse the existing graph.

Before you **rebuild** or replace graph files, stop the service with `openmapx services stop osrm`. Plan for downtime.

```bash
openmapx data download osm europe/germany
openmapx services enable osrm
openmapx services build osrm --region europe/germany
openmapx services start osrm
curl -fsS 'http://127.0.0.1:5000/route/v1/driving/13.405,52.52;11.575,48.137?overview=false'
```

OSRM expects longitude first. Look for `Ok` and a route distance and duration. For `NoRoute` or `NoSegment`, check whether both points are on connected roads within the extract. A failed rebuild keeps the previous graph. Start the service again to use it.

## BRouter for cycling {/* #optional-brouter-bicycle-routing */}

Set `SERVICE_BROUTER_REGION` in `infra/docker/.env` before startup. It defaults to `europe/germany` and accepts a Geofabrik path or `planet`. This selection is independent of the extract used by the other engines.

```bash
openmapx services enable brouter
openmapx services start brouter
openmapx services logs brouter --follow
```

BRouter downloads [prebuilt segments](https://brouter.de/brouter/segments4/) covering the region and neighboring areas. Its volume is excluded from backups. Reserve disk for two generations plus 1 GB. The default refresh interval is 168 hours. A failed refresh keeps active coverage and retries after an hour. A changed region needs a successful download before serving.

The service listens on host loopback port 17777 unless `BROUTER_HOST_PORT` overrides it. For resource limits, check `BROUTER_MEMORY` and the `SERVICE_BROUTER_` settings for Java heap, thread count and request timeout.

Test an untimed cycling route without stop optimization. Timed routes, stop optimization and some combinations of gravel and avoidance preferences use Valhalla. Preserve OpenStreetMap and elevation credits when sharing results. See [BRouter's source notices](https://brouter.de/).

## Verify directions in OpenMapX {/* #verifying-the-engine */}

After changing local services, check `openmapx services selected` and run `openmapx services start api` to apply the selected endpoints. This can briefly interrupt the API. Enable the matching integration and request [directions](../features/directions.md) in each required mode. Check attribution to see who answered.

If a direct query succeeds but the map uses another service, check the requested mode, provider order, quota, coverage and [endpoint precedence](../administration/integrations-administration.md#the-config-cascade). A selected local service wins over the provider's endpoint setting. Next, OpenMapX checks `VALHALLA_URL` or `OSRM_URL`. Only OSRM has a public fallback.
