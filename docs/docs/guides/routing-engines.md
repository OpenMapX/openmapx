---
title: Configure routing
description: Select a hosted or local routing provider, prepare Valhalla, OSRM or BRouter, and test directions.
---

# Configure routing

Choose a provider for the travel modes you need. Run the examples from the instance directory as its owner.

| Provider                                     | What it can plan                                                 | Setup                              |
| -------------------------------------------- | ---------------------------------------------------------------- | ---------------------------------- |
| [Valhalla](#valhalla)                        | Driving, motorcycle, cycling and walking, including timed routes | Build and activate a graph         |
| [OSRM](#osrm)                                | Regional driving                                                 | Build a regional graph             |
| [BRouter](#optional-brouter-bicycle-routing) | Cycling with bicycle-specific preferences                        | Download prebuilt segments         |
| [Hosted Valhalla](#engine-request-budgets)   | Basic driving, cycling and walking                               | Approve a paid overpass.ch account |

In **Admin → Integrations**, enable the matching provider. Under **Routing → Configuration → Provider order**, keep only engines you trust with coordinates and route preferences. The default order is BRouter, Valhalla, OSRM. An empty list disables routing. The OSRM public demo is unavailable.

Choosing `local` or `hosted` for routing during [setup](../install/configuration.md#initial-provider-choices) sets the order to Valhalla alone. The hosted option also sets **Hosted basic directions** to `primary`. [Change these host overrides](../install/configuration.md#per-integration-and-per-service-overrides) before switching to local routing or adding another provider.

<details>
<summary>Connect an engine you run on another server</summary>

Open `routing-valhalla`, `routing-osrm` or `routing-brouter`. Remove saved credentials before changing the address. [Enter the base URL](../install/configuration.md#backend-endpoint-overrides) and confirm the exact address, including any path, in **Operator-controlled endpoint**. [Test a route](#verifying-the-engine).

</details>

## Hosted basic directions {/* #engine-request-budgets */}

A hosted request sends waypoints, language and route options to overpass.ch. During navigation it may include direction of travel. The provider can log metadata including query hashes. Keep OpenStreetMap credits visible.

1. Check that the [paid routing plan](https://overpass.ch/docs) covers your deployment, client access and personal data processing.
2. In **Valhalla Routing → Configuration**, set **overpass.ch service agreement** to `paid-approved`. Save a dedicated **overpass.ch server key** under **Credentials**. Choose **Hosted basic directions** below and save.
3. [Approve](../administration/integrations-administration.md#data-use-policy) `overpass-ch-routing` under **Admin → Settings → Data use → Approved source IDs**. Keep Valhalla in the provider order and [test directions](#verifying-the-engine).

| Mode                  | When a request goes online                                            |
| --------------------- | --------------------------------------------------------------------- |
| `off` (default)       | Never                                                                 |
| `primary`             | Directly for compatible requests, even with a local graph             |
| `coverage`            | Only for a verified gap in every compatible local engine              |
| `outage`              | Only after temporary local failures such as timeouts or server errors |
| `coverage-and-outage` | Either a verified gap or a qualifying outage                          |

**Local queries only** suspends hosted requests. Disable outage backup before maintenance if even a temporary failure must keep routes local. A refusal, cancellation or exhausted budget cannot authorize a transfer.

Hosted directions exclude timed trips, closure exclusions, optimization, map matching, traffic verification, elevation and isochrones. With `primary`, this integration stops offering the local Valhalla router. Check other engines for features you need.

<details>
<summary>How OpenMapX determines a coverage gap</summary>

OpenMapX checks the waypoints and straight lines between them. Engines covering the trip get priority. A partially covered result carries `partial: "area"`. An engine wholly outside the requested area is skipped. A valid no-route answer from an engine without a known gap ends the search.

Only managed Valhalla can match its running graph to the [boundaries of its build inputs](./osm-data-queries.md#coverage-of-the-local-extract). Downloading or linking another region leaves coverage unchanged. OpenMapX checks the graph again before sending coordinates. If it changed, repeat the request.

Unverified graphs, OSRM, BRouter and custom endpoints cannot confirm a gap. A compatible engine with unknown coverage gets its usual local attempt and blocks geographic backup, even when Valhalla reports a gap.

</details>

<details>
<summary>Request limits</summary>

The provider bills by processing time or trip size. OpenMapX reserves the full 60-second allowance and requires a shared store. All API replicas together can send one hosted route per minute and 200 attempts per 31 days. Monitor other clients on the account separately.

Routing also limits each engine across clients with `providerRequestsPerMinute` (3,000) and `providerRequestsPerDay` (500,000). If the shared store fails, each process counts these general limits independently.

</details>

## Valhalla

[Navigation alerts, junctions and landmarks](./osm-data-queries.md#engine-order-and-public-requests) use a separate OSM service. An operator-controlled Valhalla endpoint handles directions and street isochrones. Elevation sampling can send the full geometry of routes from any provider. It uses managed Valhalla first. To allow remote sampling, enable **Valhalla Routing** and set `VALHALLA_HEIGHT_CONTROLLED_ENDPOINT` to your server. The API appends `/height` and sends no routing credentials. Leave it unset to skip remote sampling.

### Prepare or replace a managed graph

With Data Manager running, choose an [extract](../install/preparing-data.md) covering the whole journey. Substitute your region for `europe/germany`. Skip the download if you already have the extract. Check [capacity](../install/requirements.md) before considering `planet`.

**Plan downtime for the build.** Every linked PBF goes into the graph. The disk check requires three times their combined size plus 64 MiB free alongside the old graph. Budget extra for intermediate files, elevation and the tile archive. Keep a separate copy of the inputs because [backups omit graphs](../administration/backup-and-restore.md#what-gets-backed-up).

<details>
<summary>Refresh an existing installation</summary>

On upgrade, stop an older container before changing links. If the graph has no valid receipt, keep the service stopped and prepare a replacement. Use `openmapx services start valhalla` to apply the current definition when ready. Restarting an older container can run its old build script.

For routine refreshes, download the extract and run `openmapx data link` or use `openmapx data update` for the selected services. The router keeps serving its previous graph across restarts. Compare the receipt and linked inputs with `openmapx check`. Run the activation preview below.

</details>

For a first installation, select Valhalla, link the extract, pull the image and preview the build.

```bash
openmapx data download osm europe/germany
openmapx services enable valhalla
openmapx data link
openmapx compose pull valhalla
openmapx data activate-valhalla
```

The last command inspects the inputs in a temporary container without starting the router or building tiles.

1. Review every file in the preview. If Valhalla is running, run `openmapx services stop valhalla`.
2. Within 15 minutes, run the exact `openmapx data activate-valhalla --approve …` command printed by the preview. Changed settings, inputs or another attempt require a fresh preview.
3. Allow hours for a large build. It may download elevation, time zones and default speeds. Publication replaces the graph and removes incompatible traffic data. Prepare matching traffic data again after activation.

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

Look for `current` under `openmapx_osm.state` and the expected streets and route summary under `trip`. [Verify directions in the map](#verifying-the-engine). For other modes try `bicycle` or `pedestrian` with closer points.

For geographic backup, check for `openmapx_osm.coverage` after verification. If absent, check for a download record with a boundary for each input and rebuild. Older or external archives without this evidence stay usable locally.

<details>
<summary>Recover an interrupted build</summary>

Check `openmapx control status`, the builder container and the last attempt shown by `openmapx data activate-valhalla`. Follow [operation recovery](../developer/build-artifacts-control.md#operator-exit) for an unresolved claim.

- `building` can outlive the builder. After a confirmed failure before publication, a previous complete graph can still start.
- `publishing` can leave incomplete files. **Keep the service stopped** until you establish the outcome and rebuild or restore a complete graph. Recheck inputs and rebuild if a restored file no longer matches its receipt.
- `completed` still needs the checks above.

</details>

<details>
<summary>Change route limits or graph settings</summary>

Bundled limits are 5,000 km for driving and motorcycle, 500 km for cycling and 250 km for walking. Driving accepts up to 20 locations. An overlong trip needs another compatible provider or shorter legs.

Change `service_limits` with a [service file override](../install/managing-services.md#service-file-overrides) for `valhalla/config/valhalla.json` or on your own server. Managed Valhalla fills defaults in a writable copy at startup. No graph rebuild is needed.

Disabling `SERVICE_VALHALLA_BUILD_ELEVATION` omits elevation from the next build. Leave `SERVICE_VALHALLA_USE_TILES_IGNORE_PBF` off. Enabling it disables host activation and makes you responsible for preparing, configuring and verifying the archive. Ordinary starts never rebuild streets.

</details>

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
