---
title: How OpenMapX works
description: What runs on your server and when a request can reach an external provider.
---

# How OpenMapX works

A **service** runs in a container. An **integration** adds a feature or connects it to a source. A **provider** answers a particular kind of request, such as a route between two points.

For example, the routing integration can ask Valhalla for driving directions. It can use a Valhalla service on your server with prepared road data, or send the trip to a hosted provider. You can make that choice separately for [search](../guides/geocoders.md), [routing](../guides/routing-engines.md), [transit](../guides/transit-engines.md) and [tiles](../guides/map-tiles.md).

## What runs on the host {/* #a-deployment-at-a-glance */}

<div className="docs-diagram" style={{"--diagram-min-width": "36rem"}} tabIndex={0} role="region" aria-label="Application request path diagram">

```mermaid
flowchart TD
    accTitle: Application request path
    accDescr: The browser can request OpenFreeMap tiles directly. Traefik routes other browser requests to the web app and API. The API uses PostGIS, Valkey, enabled local engines, and configured hosted providers.
    Browser["Browser"] --> Proxy["Traefik · TLS"]
    Browser -.-> Tiles["OpenFreeMap tiles"]
    Proxy --> Web["Web app"]
    Proxy --> API["API + integration host"]
    API --> Storage["PostGIS + Valkey"]
    API --> Providers["Local engines or<br/>hosted providers"]
```

</div>

The [installer](../install/getting-started.md) renders a Docker Compose deployment. Traefik routes requests to the web app and API. PostgreSQL with PostGIS stores persistent data. Valkey holds cache and other shared runtime state. The host CLI and timers run Docker commands on the instance owner’s behalf.

The data manager [downloads and prepares regional data](../install/preparing-data.md) for local engines. Starting a service does not populate it. Use [service management](../install/managing-services.md) to choose engines and [integration settings](../administration/integrations-administration.md) to connect them to features.

## Where data goes {/* #where-data-comes-from */}

For [OpenFreeMap tiles and glyphs](../guides/map-tiles.md), the browser contacts the provider directly. With [hosted tiles outside local coverage](../guides/map-tiles.md#show-a-map-beyond-your-local-extract) enabled, the main map requests the provider’s TileJSON metadata on first use and sends coordinates for tiles outside or crossing the local boundary. These reveal the approximate view to OpenFreeMap directly or to MapTiler through the API.

Search, directions, live updates and photos may each contact different providers. Even a local engine may have a hosted fallback. Review your [integrations](../guides/integration-directory.mdx), source policy and privacy page before using personal locations.

Install only [community extensions](../administration/community-extensions.md) you trust. Server code runs inside the API with access to instance data. Browser code has the page's access in the browser and the mobile web view. Container services receive the grants you approve.

For implementation details, see the [runtime architecture](../developer/architecture.md) and [integration contracts](../developer/integration-system.md).
