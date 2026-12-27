---
title: Configure routing
description: Select a hosted or local routing provider, prepare Valhalla, OSRM or BRouter, and test directions.
---

# Configure routing

Choose a provider for the travel modes you need. A single Valhalla service can handle all the ground modes below. Add another engine only for a specific need.

| Provider                                     | Modes                                                            | Without a local service or custom endpoint |
| -------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------ |
| [Valhalla](#valhalla)                        | Driving, motorcycle, cycling and walking, including timed routes | Optional paid basic directions             |
| [OSRM](#osrm)                                | Regional driving                                                 | Unavailable                                |
| [BRouter](#optional-brouter-bicycle-routing) | Cycling with bicycle-specific preferences                        | Unavailable                                |

In **Admin → Integrations**, open `routing-valhalla`, `routing-osrm` or `routing-brouter`. For a server you control, enter its base URL and confirm the exact address, including any path, in **Operator-controlled endpoint**. Remove saved credentials before changing the address. For local routing, prepare the service below, then [apply the selection](#verifying-the-engine).

**Routing → Configuration → Provider order** defaults to BRouter, Valhalla, then OSRM. Keep only the engines you want to receive coordinates and route preferences. An empty selection disables routing. OpenMapX skips incompatible engines. A valid no-route answer ends the search even when the engine's coverage is unknown. The public OSRM demo is disabled.

Managed Valhalla can confirm which graph it has loaded. OpenMapX matches that graph to the [boundaries of its exact build inputs](./osm-data-queries.md#coverage-of-the-local-extract). Downloading or linking a different region leaves the running graph's coverage unchanged. During verification or when a boundary is missing, OpenMapX asks the local engine as usual.

OSRM cannot confirm its loaded graph. If OSRM can handle the requested mode and options, OpenMapX tries it locally and **blocks automatic geographic backup**, even when Valhalla reports a gap. The same applies to BRouter, custom endpoints and other engines without verified serving data. An explicitly enabled outage backup still needs a qualifying failure.

OpenMapX checks the waypoints and straight lines between consecutive stops. If any part leaves the extract, another compatible engine gets priority. A route from an engine with partial coverage carries `partial: "area"`. Results from an engine wholly outside the requested area are skipped. [Navigation alerts, junctions and landmarks](./osm-data-queries.md#engine-order-and-public-requests) use an independent OSM query service.

## Limit hosted requests {/* #engine-request-budgets */}

For basic driving, cycling or walking directions, open **Valhalla Routing → Configuration**. Confirm that your [paid overpass.ch routing plan](https://overpass.ch/docs) covers your deployment, client access and personal data processing before choosing `paid-approved` in **overpass.ch service agreement**. Save a dedicated **overpass.ch server key** and choose **Hosted basic directions**. After saving, approve `overpass-ch-routing` under **System settings → Approved source IDs**. The account receives waypoints, language and route options. It may record request metadata including query hashes. Keep OpenStreetMap credits visible.

- `off` keeps hosted directions disabled.
- `primary` sends compatible requests directly to overpass.ch.
- `coverage` allows a transfer only when every compatible local engine confirms a gap. OpenMapX checks the serving graph again before sending coordinates. If the graph changes, repeat the request to use the new data.
- `outage` allows a transfer after temporary local failures such as timeouts or server errors.
- `coverage-and-outage` permits both reasons. A refusal, cancellation or exhausted budget does not authorize a transfer.

Keep Valhalla in the provider order. The account covers basic directions only. Timed trips, closure exclusions, route optimization, map matching, traffic verification, elevation and isochrones need their own compatible local or operator-controlled service. Turning on **Local queries** suspends hosted requests. Before maintenance, turn off hosted fallback if a stopped engine must never trigger it.

OpenMapX requires shared admission storage and reserves the full 60-second processing allowance for each hosted route because the provider bills by processing time or trip size. This limits the deployment to one request per minute and 200 attempts per 31-day window across API replicas. Monitor the account separately for other clients. Routing's `providerRequestsPerMinute` and `providerRequestsPerDay` also apply to each engine across all clients. Their defaults are 3,000 and 500,000.

## Valhalla

For a server you control, [configure the endpoint](../install/configuration.md#backend-endpoint-overrides) in **Valhalla Routing → Configuration**. Directions and street isochrone requests use that server. Separate elevation sampling can send the full geometry of routes from any provider. It uses the managed service first. With no managed service, enable **Valhalla Routing** and set `VALHALLA_HEIGHT_CONTROLLED_ENDPOINT` to a base URL you control. The API appends `/height` and sends no routing credentials. Leave it unset to skip remote sampling.

### Prepare or replace a managed graph

Run these commands from your [installation](../install/getting-started.md) directory on the Docker host with Data Manager running. Choose an [OpenStreetMap extract](../install/preparing-data.md) that covers the entire journey. You can reuse an existing extract. Check [capacity](../install/requirements.md) before considering `planet`.

On upgrade, stop an older Valhalla container before changing its links. Use `openmapx services start valhalla` to apply the new service definition before resuming routine refreshes. An in-place restart of an older container can still run its original build script. If the existing graph has no valid receipt, keep the service stopped and prepare a graph as below.

For the first installation, select Valhalla, link the extracts and make the image available.

```bash
openmapx data download osm europe/germany
openmapx services enable valhalla
openmapx data link
openmapx compose pull valhalla
openmapx data activate-valhalla
```

For a refresh, download the new extract and run `openmapx data link`, or use `openmapx data update` for the selected services. The managed router continues using its previous graph across restarts. Run `openmapx check` to compare its receipt with the linked inputs. Run `openmapx data activate-valhalla` to inspect the proposed replacement. This starts a temporary inspection container without starting the router or building tiles.

Check every listed file. All linked PBFs go into one graph. The disk check requires three times their combined size plus 64 MiB free while the old graph is still present. Allow extra space for intermediate files, elevation and the tile archive. The build can take hours and may download elevation, time zones and default speeds. Keep a separate copy of the inputs needed to reproduce your last good graph. [Instance backups omit routing graphs](../administration/backup-and-restore.md#what-gets-backed-up).

Schedule downtime for the whole build. On a running installation, first run `openmapx services stop valhalla`. Run the exact `openmapx data activate-valhalla --approve …` command printed by the preview within 15 minutes. A different configuration, a new input or an earlier build attempt requires a fresh preview. Publication replaces the graph and removes incompatible traffic data. Traffic maintenance must prepare compatible data again.

### Verify or recover Valhalla

After the build succeeds, start the service and test a route inside your extract. Choose a road whose name or route changed if you need to verify a refresh.

```bash
openmapx services start valhalla
openmapx check
curl -fsS http://127.0.0.1:8002/status
curl -fsS http://127.0.0.1:8002/route \
  -H 'Content-Type: application/json' \
  -d '{"locations":[{"lat":52.52,"lon":13.405},{"lat":48.137,"lon":11.575}],"costing":"auto"}'
```

Look for `current` under `openmapx_osm.state` and the expected streets and route summary under `trip`. For geographic backup, also look for `openmapx_osm.coverage` after the archive check finishes. If it stays absent, verify that each linked input has a matching download record with a boundary and rebuild the graph. External archives and older builds without this evidence stay usable locally. A status response alone cannot confirm routing. For other modes try `bicycle` or `pedestrian` with closer points. The bundled configuration limits driving and motorcycle trips to 5,000 km, cycling to 500 km and walking to 250 km. A driving route takes up to 20 locations. For a longer trip the app says that it is too long for the travel mode, unless another engine can plan it. If you connect your own Valhalla server, set `service_limits` there for each mode.

If a build stops or its reply is lost, check `openmapx control status`, the builder container and the last attempt shown by `openmapx data activate-valhalla`. Follow [operation recovery](../developer/build-artifacts-control.md#operator-exit) for an unresolved claim. A recorded `building` phase can outlive the builder. After a failure before publication, a previous complete graph can still start. An interruption during `publishing` can leave incomplete files. Keep the service stopped until you have reconciled the outcome and rebuilt or restored a complete graph. A `completed` attempt still needs the checks above. A restored file can have a different identity, so recheck the inputs and rebuild if the receipt no longer matches.

Use a [service file override](../install/managing-services.md#service-file-overrides) for `valhalla/config/valhalla.json` to change route limits. The container uses a writable copy and fills in Valhalla's defaults. A changed file applies the next time the service starts and does not need a new graph. Turning off `SERVICE_VALHALLA_BUILD_ELEVATION` omits local elevation data from the next build. Leave `SERVICE_VALHALLA_USE_TILES_IGNORE_PBF` off for managed builds. Both settings of this option keep ordinary starts free of street builds. Turning it on disables host activation and leaves archive preparation, configuration and source verification to you.

## OSRM

OSRM requires a graph build before startup. The managed build uses the image's `/opt/car.lua` and refuses `planet.osm.pbf` and inputs over 50 billion bytes. This profile can avoid motorways, tolls or ferries, but only one of them at a time. OpenMapX sends a request that avoids several to the next engine. Without one, the app asks for fewer options.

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

If a direct query succeeds but the map uses another service, check the requested mode, provider order, quota, coverage and [endpoint precedence](../administration/integrations-administration.md#the-config-cascade). A selected local service wins over the provider's endpoint setting. Next, OpenMapX checks `VALHALLA_URL` or `OSRM_URL`. Environment URLs also require the matching control declaration.
