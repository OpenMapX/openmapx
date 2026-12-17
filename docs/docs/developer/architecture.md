---
title: "Architecture"
description: "Trace a map request from a client to its source and find the code behind a service or feature."
---

# Architecture

OpenMapX serves a web map and an application API. The API hosts integrations that provide features, such as route planning. Some integrations call an external provider. Others depend on a service running in the deployment. An extension can supply both an integration and a service.

## Runtime topology

<div className="docs-diagram" style={{"--diagram-min-width": "38rem"}} tabIndex={0} role="region" aria-label="Runtime dependencies">

```mermaid
flowchart TD
  accTitle: Runtime dependencies
  accDescr: The API uses PostGIS and Valkey and routes requests to local or external providers. Data Manager prepares engine inputs. The host publishes status for the API and Data Manager.
  user[Web app or mobile shell] --> api[API and integration host]
  api --> db[(PostGIS)]
  api --> cache[(Valkey)]
  api --> provider[Upstream provider]
  api --> engine[Local engine]
  api --> manager[Data manager]
  manager --> data[(Prepared data)]
  engine --> data
  api --> snapshot[(Host status)]
  manager --> snapshot
  host[Host timer] --> snapshot
  host --> docker[Docker]
  agent[Operations agent] --> docker
```

</div>

The diagram shows application and management dependencies. The reverse proxy routes public requests to the web app, API and explicitly exposed services. Browsers can also contact selected suppliers directly, for example to fetch tiles. Check [provider disclosures](../administration/integrations-administration.md) before assuming a request stays on the instance.

The API serves application routes, enforces access and runs the integration host. PostGIS stores accounts, settings, jobs and application data. Valkey supports caching, coordination and shared quotas. Optional engines need the appropriate data and network bindings to serve a request.

Data Manager prepares datasets and coordinates long-running imports. The [host timer](../administration/monitoring.md#set-up-the-watchdog-timer) publishes status for the API and Data Manager through read-only mounts. The operations agent still has the Docker socket and registry credentials. [Operation recovery](./build-artifacts-control.md) explains how the system handles interrupted work.

## Trace a request

Consider a public transit search.

1. The client asks the API for available [capabilities](./using-the-api.md). It can hide controls that lack an available provider.
2. The API dispatches a transit request to the integration's registered route. The orchestrator checks coverage, supported methods, user constraints, policy and health before selecting [transit providers](./transit-integrations.md).
3. A provider acquires data through host clients, parses the upstream format and converts it to the shared mobility model. Each record keeps its source, freshness and attribution.
4. The orchestrator merges compatible results. The client displays the selected records and credits the suppliers that contributed to them.

To investigate missing results, check the selected integration first, then its service binding or public endpoint, then source coverage and freshness. A healthy process can still lack the required regional data.

## The monorepo

| Change                                    | Start here                                                                                  |
| ----------------------------------------- | ------------------------------------------------------------------------------------------- |
| Map, panels or account UI                 | `apps/web`. The client shares a MapLibre instance through React context.                    |
| Mobile bridge, navigation or permissions  | [`apps/mobile`](./mobile-architecture.md)                                                   |
| Route, authentication or generated client | [`apps/api/src/routes`](./api-surface.md), `packages/core/src/api`                          |
| Database and shared tables                | [API migrations](./development-setup.md#api-migrations), `packages/db-schema`               |
| Built-in provider or UI feature           | [`integrations/<id>`](./writing-an-integration.md), `packages/integration-framework`        |
| Installed extension                       | [Backend and web SDKs](./building-an-external-extension.md), `packages/extension-contracts` |
| Container selection or configuration      | [`services/<id>/service.json`](./service-manifest.md), `packages/core/src/services`         |
| Data preparation                          | `services/data-manager` and `apps/transitous-runner` for isolated Transitous preparation    |
| Operator commands or Docker operations    | `packages/cli` and `apps/ops-agent`                                                         |
| Shared languages and labels               | `packages/i18n` and each integration's `strings/`                                           |

## The capability model

An integration **domain** groups related provider interfaces. A service **capability** names something a container supplies. A **binding** selects the service that fulfills an integration requirement. A routing provider can, for example, use a local engine or a hosted API. Follow the [resolution rules](./integration-system.md#capability-requirement-resolution) before changing fallback behavior.

## The mobility data plane

Keep format parsing in `packages/mobility-formats`, independent of network or selection policy. Use `packages/mobility-core` for shared entities, freshness and attribution. Integration adapters own supplier-specific requests and mapping. Orchestrators own cross-provider ordering and selection. Preserve provenance through caches and partial responses. The [licensing contract](./licensing.md) describes how to present the resulting credit.

Review the [user-data trust model](./user-data-trust-model.md) for private fields. Installed backend and browser code share the privileges of their hosts. Ordinary synchronized content remains readable by the server.
