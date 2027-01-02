---
title: "Integration contracts"
description: "Connect a provider to OpenMapX, resolve dependencies, apply data policies and keep credits with results."
---

# Integration contracts

An integration can register a provider, serve a route, schedule work or add controls to the map. A service runs a separate process. Use [the built-in walkthrough](./writing-an-integration.md) for a first endpoint, [the extension guide](./building-an-external-extension.md) for packaged code or [the service manifest](./service-manifest.md) for a container.

## Built-in versus installed

The API imports built-ins from the repository. They can use the integration framework. The host supplies installed code with a frozen subset of that framework through `@openmapx/integration-sdk` and supplies browser code with `@openmapx/web-sdk`. Installed providers can register in the same domains as built-ins where the SDK exposes a registrar. Provider ordering, peer discovery, metrics and other integrations' policy remain host responsibilities.

**Both kinds of backend code execute with the API process's privileges.** A verified digest establishes which bytes were installed. It cannot establish that the code is safe. Browser extensions also run in the application's own origin. Review [the installation risks](../administration/community-extensions.md) before running third-party code.

## The manifest

Read the [manifest schema and validator](https://github.com/OpenMapX/openmapx/blob/main/packages/extension-contracts/src/integration.ts) for accepted fields, types and bounds. An unknown top-level field fails validation. Use the [minimal working example](./writing-an-integration.md#write-the-manifest) as a starting point.

| Field                            | What it controls                                                                                                                                 |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`, `domains`                  | A unique lowercase slug matching the directory and at least one feature domain. A domain alone registers no behavior.                            |
| `quality`, `version`, `platform` | New built-ins declare `built-in`. Installed manifests require a semantic version and protocol, and can declare only `community` or omit quality. |
| `dependencies`                   | Other integration IDs that must load first. Missing dependencies and cycles can prevent loading.                                                 |
| `requires`                       | A service by ID or a capability by name. Use `optional: true` only if the feature handles its absence.                                           |
| `backend`, `frontend`            | The handler and UI surfaces you implement. A browser entry also requires `webPlatform`.                                                          |
| `configSchema`                   | Operator settings and credential fields.                                                                                                         |
| `dataSources`, `subjectData`     | Upstream use and personal data stored by this integration, respectively.                                                                         |

### Config schema

Define a JSON object schema. Give each operator-facing field a clear title and description. Keep credentials in fields marked `"x-openmapx-secret": true`. Marking a string as a password for display alone is insufficient. Supply `x-openmapx-setup` with the provider's signup URL and steps where useful. Check the [configuration order](../administration/integrations-administration.md#the-config-cascade) before using a default.

Read values from `ctx.config` and the provided secret facilities. Never send credentials in public metadata, UI bundles, logs or diagnostic messages. A missing vault key can prevent startup even before a request reaches the integration.

### Health checks

A required service dependency needs a `healthCheck`. A health check may be a single object or an array. Any failing check makes the integration down. Otherwise, a single success makes it up. If no check can run, it is unconfigured. Use `http`, `tcp`, `ping` or `custom` as supported by the host. A URL template can use `${configKey}`, `${service:<id>}` or `${endpoint:<id>}`. Missing required settings or services can leave a check unconfigured. The host runs only checks that stay within the deployment. It skips a check registered with `ctx.registerHealthCheck` when the integration declares a hosted data source or, for an installed integration, has a remote binding. An integration with skipped checks stays available to clients when another check fails, and unconfigured checks do not make it unconfigured. Avoid spending a supplier's quota on an expensive probe. See [integration health](../administration/integrations-administration.md#integration-health).

## Capability requirement resolution

Read `ctx.getRequiredService(key)` after declaring `requires`. A resolved entry contains `serviceId`, `url` and `enabled`. The URL uses Docker DNS. A host-run API generally cannot resolve it.

- A service requirement names one enabled service. Look it up by ID.
- A capability requirement selects a sole eligible provider. With multiple candidates, an administrator must [choose a binding](../administration/integrations-administration.md#capability-bindings). Look it up by capability name.
- `osm-query` has its own engine ordering. Use the shared Overpass client for live choice and fallback.
- For an unresolved optional requirement, omit the capability, report unavailability or use a declared fallback that respects the same privacy and data-use controls.

### Platform endpoints

Call `ctx.resolvePlatformEndpoint(id)` for a backend that may be local, operator-configured or public. The usual precedence is an enabled required service, the integration's own URL setting mapped in `endpointConfigKeys`, the operator's environment and then a public default where one exists. The result is `{ url, source }` or `null`. A health check using `${endpoint:<id>}` follows the same selection.

The built-in `geocoding-photon` provider uses `resolvePhotonEndpoints` for [Photon and Tachyon](../guides/geocoders.md#choosing-between-photon-and-tachyon). The health probe checks the first endpoint. Only the provider retries the lookup on an error or empty result. Include the resolved order in the cache identity and credit the engine that supplied the result.

If your feature queries Overpass, add it to `scripts/overpass-disclosure.test.ts`. Unless it uses only local engines, declare both Overpass sources in its manifest. Public servers stay disabled, even for manually configured URLs. See [OSM query engines](../guides/osm-data-queries.md) for provider order and failure handling.

## Data sources

For each static upstream, choose a stable `sourceId` and declare the supplier name, URL, country, privacy URL, [scoped licensing](./licensing.md), attribution, commercial-use conditions and how user data reaches it. Record the actual credential owner, exposure, personal data, cookies and processing terms. Identify distinct data, engine and service obligations. Unknown terms do not grant permission to redistribute data.

Update the source-ID entries under `dataSources` in `strings/en.json` and `strings/de.json` with the manifest. Describe the request and recipient in language the user can understand. Include any integration-specific privacy notice and retention information. Run `pnpm check-data-flows`, `pnpm check-legal-tables` and `pnpm check-translations`.

### Runtime data sources

For a feed catalogue that changes independently of a release, set `runtimeDataSources: true`, omit static sources, and provide localized `domain:<domain>` disclosures. Register a validated list with `ctx.setDataSources(sources)`. Serve **only the returned list**. The host rejects invalid entries, repeated IDs and conflicts with static or already registered sources. A dropped ID has neither attribution nor a policy decision.

Each accepted list replaces the previous list. Apply policy again when serving cached content. An installed integration sees only its own IDs from `ctx.getDisallowedSourceIds()`. Declare the actual underlying feeds even when an endpoint comes from the platform.

### Captured contributor contract

Capture the exact suppliers, notices, licensing and retrieval metadata **when acquiring a record**. Cache them together. A record's supplied `contributors` list is authoritative, including `[]`. Never fill gaps from the current domain catalogue or the integration's full source list.

- For one known supplier, capture it inside the cache-miss callback before the upstream request.
- When the reply determines the supplier, capture a catalogue before the request, then resolve only the IDs present in the reply. A missing link stays unknown. Include runtime feed and per-file notices.
- For mixed records, preserve ownership by field. Project only the fields used in the view. Keep the winning supplier through deduplication, fallback, serialization, export and offline storage.
- Apply list limits and sorting before collecting credits. Preserve indexed suppliers before slicing or reordering stops. When a result mixes a hosted service and operator data, retain both sets of terms.
- Preserve distinct notices even for repeated supplier IDs. Follow [attribution placement](./licensing.md#attribution-placement) for permanent notices, links and detail views. Use [geometry spans](./writing-an-integration.md#composed-route-geometry-receipts) when combining road routes.

Built-ins can use `captureIntegrationContributorCatalogue`, `resolveCapturedContributors`, `withContributors`, `captureFieldContributors` and `contributorsForRecordFields` from `@openmapx/integration-framework`. Installed code uses the [SDK helpers](./building-an-external-extension.md#routing-contributors-from-several-sources) with its own sources.

## The integration context

Implement `setup(ctx)`. Register routes, providers, timers and handlers during setup. Start work that requires a live generation with `ctx.onActivate` and release resources with `ctx.onShutdown`. Avoid retaining mutable state across reloads. See the [context types](https://github.com/OpenMapX/openmapx/blob/main/packages/integration-framework/src/context.ts) and [installed context](https://github.com/OpenMapX/openmapx/blob/main/apps/api/src/integration-public-context.ts).

### Services available to integration code

Use the scoped logger, configuration, secret, HTTP, cache and database clients. Inject these into provider factories so fixture tests can replace network access and observe cancellation.

### Choosing the HTTP path

| Request                                                                                     | Use                                                                                |
| ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Credentials, binary data, streams, headers, tiles or quota-bound requests                   | `ctx.http` or an injected `HttpClient`                                             |
| Public unkeyed JSON from a fixed host in built-in code                                      | `fetchJson` from `@openmapx/core`                                                  |
| Addresses from feeds or settings needing specific mirror authorization or download handling | Built-in `safeFetch*` helpers or `mobilityHttpTransport`                           |
| A website named by a place in the map data, in built-in code                                | `readVenueWebsite` from `@openmapx/core/server`                                    |
| Quota-bound acquisition                                                                     | `ctx.upstreamRuntime` for admission and caching, with the appropriate client above |

`readVenueWebsite` is the only way to reach a host that no rule can name in advance. It reads one page over HTTPS within fixed limits, follows `robots.txt` and passes its purpose to the host, which requires the `venue-website` source in the manifest and the administrator's approval. Return links from the page, never its content.

`ctx.http` accepts configurable public HTTP(S) destinations. It rejects URL credentials and non-public addresses, pins checked DNS answers to each new socket and checks every redirect. Match `HTTP_DESTINATION_REFUSED` by code across bundle boundaries. The reason distinguishes `policy` from `resolution`. Never log the full destination or credentials.

For an installed integration, only an enabled, declared and resolved service from the **same extension package** can receive private requests under this exception. The host checks both recorded owners. Built-ins retain access to resolved services and explicitly scoped [operator endpoints](https://github.com/OpenMapX/openmapx/blob/main/apps/api/src/utils/integration-http-policy.ts). For a built-in engine, declare the setting in `endpointConfigKeys`. The host resolves the active endpoint and limits private access to its origin, including the port. The MOTIS service requirement also identifies sharing integrations that use the operator’s MOTIS and Transitous URLs. Built-in backends outside the platform endpoint registry can mark a specific field with `x-openmapx-private-endpoint`. Installed extensions cannot grant themselves private access with either declaration. For an installed runtime provider, an administrator can [approve an authenticated HTTPS endpoint](../guides/openconditions.md#authenticate-a-remote-endpoint). Use a non-secret URL setting and send only the reviewed GET operations with optional `Accept` and `User-Agent` headers. The host checks the installed owner, version, destination and operation before adding a proxy credential at dispatch. The credential is unavailable through `ctx.secrets`. A private address grant applies only to the reviewed endpoint. It never grants direct access to the publishers in a remote catalogue. Run `pnpm check-provider-http`. Raw `fetch` bypasses these controls.

A request of a built-in integration to a hosted service also needs a rule in [`provider-operations.ts`](https://github.com/OpenMapX/openmapx/blob/main/apps/api/src/services/provider-operations.ts) that names the integration, the source, the host and the path. Without one, administrators see **Operation unavailable for this integration**. Add GET requests as a path pattern and a publisher's POST query as one exact address, list required credentials in `accountFields` and test the addresses your client really builds. List a supplier that is only credited under the source whose service returns its data.

### Shared and local caches

Use `ctx.cache.withCache` for one TTL. If the TTL depends on the reply, capture a writer before starting the request so an administrator's cache clear also invalidates the pending write. `pnpm check-integration-cache-writes` checks this pattern. Include source, region, account boundary and policy in the cache design where relevant. Keep sensitive data out of shared caches. Forward `ProviderCallContext.signal` through calls and refreshes.

An integration that asks for the providers of a domain served by an integration with `runtimeDataSources` can receive data whose permission is taken back at any moment. From then on its `withCache` calls neither read, keep nor share an answer, and a cache clear refuses the answer of a request under way. You declare nothing for this.

### Shared request admission

`upstreamRuntime.admitSharedRequest?({ scope, key, policy?, signal? })` is a separate opt-in capability for upstream identities shared across integrations. `scope` and `key` are nonempty strings supplied by the consumer; the host hashes them into `upstream-shared:` keys outside integration cache scopes. Choose the identity from the upstream's actual quota boundary. Do not include integration IDs, result receipts, bounding boxes or reload generations when those do not change that boundary. Result-cache identity may need those values even though admission identity must omit them.

A numeric `policy` contains `id`, `limit`, `durationMs` and `minIntervalMs`. Admission atomically checks a shared cooldown and the policy's counter/spacing using Redis time. The window starts on its first admitted request; each policy ID has its own counter and spacing, while cooldown is shared by the whole `scope`/`key`. Allowed decisions return `remaining` (or `null` without a numeric policy); denials identify `spacing`, `quota`, `cooldown` or `store_unavailable` and return `retryAfterMs` where known. Calling without `policy` checks cooldown without inventing numeric quota counters.

`deferSharedRequests?({ scope, key, delayMs, signal? })` extends a shared cooldown without shortening an existing one. Both methods support caller cancellation and bound each store operation to three seconds.

Cancellation after dispatch can leave a conservative reservation or cooldown. Never publish late data to the canceled caller. If the shared store fails, follow the supplier's policy. A process-local counter cannot enforce a quota across integrations or restarts.

### Database migrations

Declare `database.migrations: true` for owned tables. The API also supplies `ctx.db` for a PostGIS requirement. Place migrations under `migrations/0001_name.sql` and number consecutively with four digits. The schema name is `ext_` followed by the integration ID with hyphens changed to underscores.

The API applies pending files in order in one transaction before importing code. It records file hashes in `public.extension_migration`. Never edit an applied file. Make changes forward-only and compatible with the previous code because an update can restore files after the database commits. Whole-database backups include these tables. The platform's own migration lock does not track them.

### Personal-data storage declarations

Declare `subjectData` if your integration stores personal data. Use `collector` with real privacy catalogue IDs or `operator_task` with bounded instructions for manual handling. Built-ins register in the catalogue. Metadata alone creates neither a collector nor database access. A transient location query still needs upstream disclosure. Run `pnpm check-subject-data` and review [the user-data trust model](./user-data-trust-model.md).

### Subject-data handlers

Prefer a cascading foreign key to `public."user"` where possible. For integration-owned data, register `ctx.registerSubjectDataHandler` once during setup, with `erase(subjectId)` and `export(subjectId)`. Scope every query to the supplied account ID, make erasure safe to retry and omit secrets from the export. An unavailable handler must never look like an empty successful export. The case records a warning and operator task.

The host refuses keep-data removal while erasures are pending. New requests after removal cannot invoke an unloaded handler. Retained data must cascade or be removed. Test disabled and uninstalled cases as well as a running provider.

### Scheduled tasks

Register `ctx.schedule` with a unique name, a deadline from one second to six hours and either a UTC cron schedule or `everyMs` of at least one minute. Tasks start after activation. Missed and overlapping ticks are skipped. Observe the supplied abort signal at deadlines and during shutdown. A timeout does not forcibly stop arbitrary JavaScript.

### Registering capabilities

Use the registrar that matches your provider contract. A custom HTTP route needs a literal method and path, explicit access policy, bounded input and a safe response. See [Change an API route](./api-surface.md).

### Tile proxies

Use `createTileProxyHandler` from `@openmapx/integration-framework/tile-proxy` for built-ins or the SDK's `/tiles` entry point for installed code. Configure the tile type, reviewed URL builder, zoom bounds, content type and cache policy. Register with `rateLimitTier: "tile"`. Preserve source restrictions and credit the visible content.

## Domains and provider contracts

Choose an existing [typed provider contract](https://github.com/OpenMapX/openmapx/tree/main/packages/integration-framework/src/contracts). Declare only operations and coverage you can supply. Validate untrusted replies. Distinguish a valid empty result from a provider declining a request or failing. Avoid manufacturing zero-valued data.

For [reverse geocoding](../guides/geocoders.md), return `null` for a successful lookup with no match and throw on failure. The selected local indexes can serve different regions from a downloaded OSM file. An empty text search, autocomplete or reverse lookup can continue to another eligible local geocoder. Test both sides of the imported region and verify which provider received the coordinates.

A regional `RoutingProvider` or `TransitProvider` can implement `getCoverage()`. Return the current boundaries as closed rings of `[longitude, latitude]` pairs in `outer` and `exclusions`, or return `undefined` when unknown. These boundaries order local choices. Geographic transfer of directions also requires proof from every applicable running engine. Transit’s `coverage.bbox` still limits discovery. Test a route with both ends inside that crosses a gap and a box that straddles the boundary. A covered road engine’s explicit no-route answer stops fallback. A street polygon cannot establish timetable coverage, so an empty managed MOTIS plan allows another planner to answer. Throw on failure or decline a request you cannot serve. Keep the provider and credits of the answer and preserve the incomplete marker when consuming [directions](../guides/routing-engines.md) or [transit plans](../guides/transit-engines.md).

| Feature                                      | Example or guidance                                                                                                    |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Routing and geocoding                        | [Valhalla](https://github.com/OpenMapX/openmapx/tree/main/integrations/routing-valhalla), [Entur](./entur-geocoder.md) |
| Public transit, vehicles and alerts          | [Transit providers](./transit-integrations.md)                                                                         |
| Rentals, charging, fuel, parking and webcams | [Mobility data sources](./data-source-integrations.md)                                                                 |
| Rides and handoff                            | [Ride providers](#ride-providers)                                                                                      |
| Air quality                                  | [Evidence and station queries](./air-quality-integrations.md)                                                          |
| Weather                                      | [Report weather readings](./building-an-external-extension.md#weather-readings)                                        |
| Natural language search                      | [Search providers](./natural-language-search.md)                                                                       |

### Ride providers

Use `ctx.registerRideProvider` and the [ride contract](https://github.com/OpenMapX/openmapx/blob/main/packages/integration-framework/src/contracts/ride-provider.ts). See [the GOFS adapter](https://github.com/OpenMapX/openmapx/tree/main/integrations/ride-gofs) for discovery, schedules and booking handoff.

Set `coverageChecked` only when the provider can establish coverage. Compare quotes only if the operator allows it and the provider's terms permit it (`permitsComparison`). A provider-supplied price is `quoted`. A local calculation from a tariff is `estimated`. Honor billing intervals. Omit an unavailable price.

Quote requests can expose precise pickup and dropoff coordinates. Disclose recipients. Never log coordinates or persist a quote, fare, person, vehicle or driver location. Send `Cache-Control: no-store`. The orchestrator applies `quoteTtlSeconds` (default 60). Cache static GOFS feed files separately and honor zero TTL.

## Map overlays

A built-in can declare a map layer, shared layer, legend, panel, control, search category and layer-selector entry. Use `legendKind: "card"` or `"toolbar"` only with `legend: true`. Supported selector sections are `transport`, `outdoors` and `weatherEnvironment`. Prefer a declarative categorical or ramp legend for static labels. Installed code must also declare a browser entry and corresponding [web SDK slots](./building-an-external-extension.md#web-code).

For a built-in layer, legend, control or panel, export the component as the default from `map-layer.tsx`, `legend.tsx`, `map-control.tsx` or `panel.tsx` respectively. Run `pnpm -C apps/web check-types` for the web host and `pnpm -C apps/api check-types` for backend code.

Use the focused `@/integration-api/...` imports for built-ins. Prefix IDs, restore sources and layers when the style changes and remove listeners, timers, layers, sources and credits when the overlay detaches. [Frame the map](./writing-an-integration.md#framing-the-map) through the host so the camera accounts for open panels.

### Crediting an overlay's sources

Credit the visible layer independently of its legend. For mixed GeoJSON or vector tiles, store captured receipts in `properties._mapAttributions` with `withFeatureContributors`. Register the actual layer IDs with `useRenderedMapAttributions`. A uniform per-layer credit is valid only when every rendered feature has that owner. An explicit empty list stops fallback. For rasters and markers, use `useRasterMapAttributions` and `useMarkerMapAttributions`.

Separate geometry, label, icon, fill and popup ownership when they differ. Keep old receipts while old content remains visible. Test filtering, hidden layers, style changes, refresh failures and unmounts. Follow [the placement rules](./licensing.md#attribution-placement).

## Load and reload integrations {/* #lifecycle-discovery-loading-and-hosting */}

The [API host](https://github.com/OpenMapX/openmapx/blob/main/apps/api/src/integration-host.ts) discovers and validates manifests, orders dependencies, resolves settings and service bindings, then imports enabled code. Installed files must match the digests recorded by the host CLI. A checkout copied into the store by hand cannot substitute for an installation.

A disabled integration skips setup. It remains visible in Admin and `/api/capabilities` but drops out of `/api/integrations`. A built-in setup failure stops staging. An installed failure can exclude that integration from the next generation and fail the corresponding installation job.

### Reload versus restart

A reload builds a separate generation and switches registry, dynamic routes and subscriptions together. A failed stage leaves the serving generation in place. Administrative changes to integration settings stage a generation with the proposed values and save them while it is still invisible to requests, so a refused stage or save publishes nothing. After activation, verify the serving state because follow-up work can outlive a registry switch. Restart the development API if changes to imported modules remain cached. Use [safe mode](../administration/safe-mode.md) to recover from installed code that blocks startup.
