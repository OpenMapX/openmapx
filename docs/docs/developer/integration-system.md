---
title: Integration system
description: "The manifest, the IntegrationContext, the typed provider contracts, domains, and the loader-to-host lifecycle that powers OpenMapX features."
sidebar_position: 3
---

# Integration system

An integration adds an application feature through a manifest and optional
provider or UI code. Built-in and installed integrations use one framework,
one `setup(ctx)` contract and the same slots. Geocoding, routing, transit, map overlays,
photos, reviews and weather use this system.

Use this reference when declaring a manifest, choosing a provider contract or
working with the host lifecycle. For a new built-in, follow
[Writing an integration](./writing-an-integration.md). For a separately
published integration or container service, follow
[Building an external extension](./building-an-external-extension.md).

[How it works](../overview/how-it-works.md) explains the service, integration and
capability model. [Integrations & bindings](../administration/integrations-administration.md)
covers operator configuration, secrets and service selection.

The main implementation boundaries are:

| Boundary                                    | Current source                                                     |
| ------------------------------------------- | ------------------------------------------------------------------ |
| Portable manifest validation                | `packages/extension-contracts/src/integration.ts`                  |
| Trusted runtime context and exports         | `packages/integration-framework/src/context.ts` and `src/index.ts` |
| Discovery, setup, activation and retirement | `apps/api/src/integration-host.ts`                                 |
| Dynamic route dispatch                      | `apps/api/src/integration-routes.ts`                               |
| Built-in web-host API                       | `apps/web/src/integration-api/`                                    |

## Anatomy of an integration

An integration is a directory. Built-in integrations live under `integrations/`
and run directly from workspace TypeScript source; community integrations live
in the operations agent's integration store, which the API mounts at
`custom_integrations/`, and contain metadata, assets and optionally a bundled
backend (`dist/backend/index.mjs`) and web bundle (`dist/web/index.mjs`) (see
[Built-in versus installed](#built-in-versus-installed)). The directory can contain these entry files:

- **`manifest.json`**: declarative metadata. Required. This is what the host
  discovers and validates; an integration with only a manifest and no code is a
  valid (if inert) integration.
- **`index.ts`**: the built-in runtime entry point; an installed integration
  ships the bundled `dist/backend/index.mjs` instead. Optional.
  It exports a `setup(ctx)` function that the host invokes once at load time,
  passing the [`IntegrationContext`](#the-integration-context). This is where an
  integration registers providers, routes, and lifecycle hooks.
- **`dist/web/index.mjs`**: an installed integration's default-exported slot map.
- **`migrations/NNNN_name.sql`**: consecutively numbered database migrations when
  `database.migrations: true` is declared.
- **`assets/**`**, **`messages/<locale>.json`** and **`strings/`**: static assets,
  browser messages and manifest metadata translations.

Most integrations also ship `strings/<locale>.json` localization files and, when
they have a frontend, a map overlay: the MapLibre layer component, plus
optional legend and panel components. An overlay's legend can be declared in the
manifest instead of shipped as code. See [Map overlays](#map-overlays).

An integration that processes personal data of its own, beyond the upstream
requests its `dataSources` describe, explains it with an optional `privacyNotice`
key in each `strings/<locale>.json`:

```json
{
  "privacyNotice": {
    "title": "Traffic reports",
    "paragraphs": ["Plain text.", { "label": "What is sent.", "text": "The location you chose." }],
    "retention": "deleted 12 months after its last use."
  }
}
```

The privacy page shows the notice under "Features of Installed Extensions",
with the title as a sub-heading, each paragraph as plain text and a `label` in
bold, and adds the `retention` text to its retention list under the same title.
It does so for every installed integration, also a disabled one, because data
collected while it was on stays; the page then says the feature is switched off.
The page takes the notice in its own language, else English, else any language
the integration ships, and then notes that the extension does not provide it in
the page's language and names the language it is shown in. A notice that does
not match this shape is not shown at all, so the page may say that no extension
adds processing; validate an external extension's notice before release.
`pnpm check-legal-tables` requires a valid notice in every locale
the page renders once an in-tree integration ships one in any locale, and
`pnpm check-legal-updated` treats a changed notice as a change to the Privacy
Policy. The notice is legal text: an external extension versions it with its
own releases, and its author is responsible for keeping it accurate.

A backend entry point wires its implementation into the context:

```ts
import type { IntegrationContext } from "@openmapx/integration-framework";

export function setup(ctx: IntegrationContext): void {
  ctx.registerWeatherProvider(openMeteoProvider);
}
```

## The manifest

The portable Zod schema lives in
`packages/extension-contracts/src/integration.ts` and is re-exported by
`packages/integration-framework/src/manifest.ts`. `validateManifest` adds semantic
checks beyond the schema shape. The fields below are the ones
that matter for understanding the system; the schema is the source of truth for
the exhaustive list.

### Identity and classification

```ts
{
  id: string;            // lowercase slug, at most 48 characters — /^[a-z0-9]+(-[a-z0-9]+)*$/
  name?: string;         // display name; falls back to id
  version?: string;      // required for community integrations: a semantic version
  description?: string;
  author?: string;
  license?: string;      // SPDX id of the integration's own code
  documentation?: string;
  platform?: string;     // minimum platform version, "major.minor"; required for community integrations
  webPlatform?: string;  // required with frontend.entry
  quality?: "built-in" | "community";
}
```

The manifest is strict at the top level: a key the schema does not name fails
validation. `validateManifest(raw, { firstParty })` applies the built-in rules
when `firstParty` is true. For a community integration it also requires
`platform` and a semantic `version`, accepts only `quality: "community"` (or no
`quality`), and refuses a `requires[].capability` that is neither well-known nor
namespaced as `<vendor>/<name>`.

The `id` names the integration's directory, its config cache
namespace, its environment-variable prefix, and its API route prefix
(`/api/integrations/<id>/...`). It is constrained to a safe slug because it also
names files, URLs, and generated build-time identifiers.

`platform` covers manifests and the backend SDK. `webPlatform` covers the web
SDK and the major versions of shared browser libraries, and applies only when
`frontend.entry` is present. Both require the same major and a host minor at
least as high as the required minor. See [Extension compatibility](./extension-compatibility.md).

### Domains

```ts
{
  domains: string[];     // required, at least one
}
```

`domains` is the integration's most important declaration. A **domain** is the
feature area an integration participates in: `routing`, `geocoding`, `transit`,
`weather`, `data-source`, and so on. Domains are the join key between
integrations and the orchestrators that consume them: a domain orchestrator asks
the host for enabled integrations in its domain. Each orchestrator defines its
own selection policy, such as first-success fallback or parallel merging.
The field is a free-form string array, so one integration can serve several
domains, and frontend-only conventions (for example `map-overlay`, which has no backend registrar) are expressed the same way. The
domains that carry a typed provider contract are enumerated in
[Domains and provider contracts](#domains-and-provider-contracts).

### Wiring: dependencies and requirements

```ts
{
  dependencies?: string[];   // other integration ids that must load first
  requires?: Array<{ service?: string; capability?: string; optional?: boolean }>;
}
```

`dependencies` controls load order: the host topologically sorts integrations
so a dependency is set up before its dependents. `requires` declares the
**backend services** the integration needs. Each entry sets exactly one of
`service` (a specific service slug) or `capability` (any service that provides
that capability), and may be marked `optional`. How these resolve at load time is
described in [Capability requirement resolution](#capability-requirement-resolution).

### Frontend and backend surfaces

```ts
{
  frontend?: {
    entry?: "dist/web/index.mjs";
    mapLayer?: boolean;      // ships a code map-layer component
    sharedMapLayer?: string; // sibling providers mount one common layer/legend
    legend?: boolean;        // ships a code legend component
    panel?: { detents?: "list" | "place" }; // ships a code side-panel component
    mapControl?: boolean;
    legendKind?: "card" | "toolbar";
    searchCategory?: { id: string; label?: string; showInChipBar?: boolean; iconPath?: string };
    layerSelector?: {
      group: "map-details" | "map-tools" | "map-types";
      section?: "transport" | "outdoors" | "weatherEnvironment";
      labelKey: string;
      icon?: string;
      preview?: string | null; // integration-root-relative SVG, e.g. "preview.svg"
      quickSelector?: boolean; // include in the desktop quick selector
    };
    overlay?: {
      id?: string;
      excludes?: string[];   // overlay ids this one is mutually exclusive with
      minZoom?: number;
      // Declarative legend — the host renders it, so no legend.tsx is needed
      // (see "Map overlays" below):
      legend?: {
        kind: "categorical" | "ramp";
        title?: string; titleKey?: string;
        items?: Array<{ color: string; label?: string; labelKey?: string }>;  // categorical
        stops?: Array<{ value: number; color: string }>;                      // ramp
      };
    };
  };
  backend?: {
    entry?: "dist/backend/index.mjs";
    routes?: boolean;        // registers routes via ctx.registerRoute
  };
  database?: { migrations: true };
}
```

`mapLayer`, `legend`, `panel` and `mapControl` advertise code components for
built-ins and installed integrations alike. An installed code slot requires
`frontend.entry` and `webPlatform`. `searchCategory` and `layerSelector` are pure
declarations the host renders (a search-bar category chip; a layer-selector
entry). `overlay` carries mutual-exclusion rules (`excludes`), `minZoom`, and an
optional **declarative legend** the host draws from the manifest, which an
overlay can use instead of shipping a `legend.tsx`. `backend.routes` signals that
the integration registers HTTP routes. Register scheduled work in code with
`ctx.schedule`; there is no `backend.cron` field. Source logos use
`dataSources[].logoAsset`, a file under `assets/`.
How an overlay renders is detailed in [Map overlays](#map-overlays).

Several enabled providers can intentionally share one overlay, as Mapillary and
Panoramax do for `street-level-imagery`. Every participant must declare the same
nonempty `frontend.sharedMapLayer` key. The rendering hosts mount the shared
layer and legend once, the layer selector exposes one toggle, and the overlay
registry creates one entry using the first enabled participant's overlay
metadata in registry order. Participants should declare the same overlay rules
and selector metadata and render all contributing providers through the common
component. Each provider captures its own supplying-source receipts at acquisition;
the shared renderer projects only the receipts for content it actually displays.
When two enabled integrations resolve to the same overlay id without a matching
shared-layer declaration, a built-in keeps the id, otherwise the first in registry
order does. The other mounts nothing, and the console names both once.

When `layerSelector.preview` is set, it names an SVG file relative to the
integration root, such as `preview.svg` or `assets/layer-preview.svg`. The host
serves the file and renders it as an external decorative image; it does not
execute preview code or insert the SVG markup into the page. Preview assets must
be SVG files no larger than 64 KiB. Remote URLs, data URLs, inline SVG values,
absolute paths, and paths that escape the integration directory are not
accepted. If `preview` is omitted or `null`, or if the image cannot be loaded at
runtime, the layer selector uses its generic placeholder.

`infrastructure` optionally declares `dataRequirements: string[]` and
`planetScale: boolean` for administration information. These fields do not
resolve a service or fetch a dataset; use `requires` for service wiring.

### Config schema

```ts
{
  configSchema?: Record<string, unknown>;   // JSON-Schema-shaped
}
```

`configSchema` is a JSON-Schema-like object describing the integration's
settings. The admin panel renders it as a form, and the host uses it to know
which keys exist, their defaults, and which are secrets. A property marked
`"x-openmapx-secret": true` is a credential: it is never shown in the config
form or in API responses and is set through the Credentials tab instead. The
**config cascade** resolves defaults, database values, vault secrets,
`config.json` and environment overrides in that order. See the
[admin page](../administration/integrations-administration.md#the-config-cascade).
An integration that declares any secret field will refuse to load at startup
unless the vault key (`OPENMAPX_SECRETS_KEY_FILE`) is usable, so a missing key is a
hard boot error rather than a silent degrade.

Author validation, packaging and installation apply the same bounded schema rule. A `pattern` must be a valid Unicode regular expression of 1–128 characters, without backslashes, parentheses, braces or alternation (`|`). Use `[.]` for a literal dot, for example `^https://www[.]ndbc[.]noaa[.]gov/`. Other supported keywords are `type`, `properties`, `required`, `additionalProperties`, `const`, `enum`, `oneOf`, `allOf`, `if`, `then`, `else`, `minLength`, `maxLength`, `format`, `minimum`, `maximum`, `minItems`, `maxItems`, `items`, `default`, `title`, `description`, `readOnly`, `x-openmapx-secret`, `x-openmapx-setup` and `x-openmapx-sharedSecretName`. Unsupported keywords are refused; this is a restricted schema vocabulary rather than arbitrary JSON Schema.

Diagnostics name the rejected field path and keyword. Supported string formats are `url`, `password`, `map-url`, `map-tile-url`, `ollama-duration`, `photon-duration` and `resource-region`; JSON Schema formats such as `uri` and `email` are refused. Schemas allow at most 16 nested levels, 4,096 nodes, 512 properties per object and 64 entries in each `enum`, `oneOf` or `allOf`. JSON values in defaults, constants and setup metadata use the same depth and node limits, with at most 512 members per array or object and strings of at most 8,192 characters.

### Personal-data storage declarations

An integration declares `subjectData` only when it stores personal data. Leaving
it out means the integration stores none; `pnpm check-subject-data` reads an
absent declaration that way and validates every declaration that is present.

Storage requiring automated collection uses `strategy: "collector"` and actual
privacy-catalogue registration IDs. Operator-managed handling uses
`strategy: "operator_task"` and bounded instructions. A declaration does not
register a collector or grant database access. Transmitting a query upstream
still needs source/privacy disclosures even when the integration stores none.
An integration that keeps personal data itself registers a
[subject-data handler](#subject-data-handlers), through which account deletion
erases it and a data export includes it.

### Health checks

```ts
{
  healthCheck?: HealthCheck | HealthCheck[];
  healthCheckIntervalMs?: number;             // override background cadence (minimum 60000)
}

interface HealthCheck {
  name?: string;
  type: "http" | "ping" | "tcp" | "custom";
  url?: string;
  urlTemplate?: string;                       // ${configKey}, ${service:<id>}, ${endpoint:<id>}
  headers?: Record<string, string>;
  requiredConfigKeys?: string[];              // unconfigured if any is unset
  category?: string;
}
```

A `healthCheck` makes the integration probeable. Probe the instance the
integration actually queries, not a fixed public URL. `urlTemplate` and `headers`
interpolate three placeholders:

| Placeholder        | Resolves to                                                                                                                                                  | When it cannot resolve                                                          |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| `${configKey}`     | The value from the config cascade, so a probe can carry an API key without hard-coding it.                                                                   | Empty; list the key in `requiredConfigKeys` to report **unconfigured** instead. |
| `${service:<id>}`  | The URL of the enabled self-hosted service.                                                                                                                  | **Unconfigured**: the service is not enabled.                                   |
| `${endpoint:<id>}` | The instance of a platform backend the integration queries, as `ctx.resolvePlatformEndpoint(id)` returns it (see [Platform endpoints](#platform-endpoints)). | **Unconfigured**: no instance is set and there is no public default.            |

An endpoint can be an internal host carrying the operator's credentials, so it
is only ever where a probe goes:

- it must be the whole URL prefix of `urlTemplate`, used once, followed by a
  path or nothing; validation rejects it anywhere else, including headers;
- the operator's credentials go only to the endpoint's own origin.

Built-in and installed integrations resolve it alike.

The resolved instance (a self-hosted service, an integration's URL setting or
the operator's URL) may be an internal host. Every other probe URL must be
public. Credentials in a URL, such as an operator's `https://user:pass@host`,
are sent as Basic auth and never shown in the status URL or an error. A
manifest's own `Authorization` header takes precedence.

Use dedicated health/status endpoints first, then the cheapest real API
endpoint, and avoid bulk downloads or heavy queries in health checks. When
`healthCheckIntervalMs` is omitted, the background scheduler picks a per-check
default based on what the check actually targets:

- **1 minute (`60000` ms)** for local/self-hosted checks (`${service:...}`,
  self-hosted/operator `${endpoint:...}`, unconfigured checks, or local-service
  custom checks);
- **15 minutes (`900000` ms)** for public external checks;
- **30 minutes (`1800000` ms)** for keyed/credentialed external checks.

When a scheduled check fails (`down`), the scheduler retries it with
exponential backoff starting at 1 minute (1, 2, 4, 8, 16 minutes up to its
normal interval) so transient outages recover quickly without hiding features
for an entire interval. Identical HTTP probes (matching URL, headers and host-exemption
context) are coalesced within each sweep so shared upstreams are probed once.
The scheduler reuses cached results between probes, prevents overlapping
scheduled probes of the same integration generation, and keeps explicit
administrator checks immediate.

For metered bilateral APIs (such as the Deutsche Bahn RIS family), credentialless
`ping` probes verify gateway reachability without spending account quota; an
administrator credential test therefore confirms gateway reachability rather
than key validity. For `transit-opentransportdata-ch`, the custom health check
probes OJP rather than polling separate GTFS-RT, SIRI-SX, fare, and formation
subscriptions on a timer.

An array of checks rolls up into one signal: all must pass. The states and how
they surface are described on the
[admin page](../administration/integrations-administration.md#integration-health).

### Platform endpoints

Some backends run wherever the deployment keeps them: as a self-hosted service,
at an instance the operator names, or as a public service. Integrations ask
for the one in use with `ctx.resolvePlatformEndpoint(id)` instead of resolving
it themselves, and their health checks probe `${endpoint:<id>}`. Both resolve
through one function, in this order:

1. the enabled self-hosted service the integration requires (`requires`);
2. the integration's own URL setting, named in `endpointConfigKeys`;
3. the operator's environment variable;
4. the public default.

Extension **containers** use a separate [service grant](./service-manifest.md#grants-and-networks)
that lists enabled built-in interpreters followed by the public pair when allowed.

For `overpass`, the platform orders eligible enabled [`osm-query` providers](./service-manifest.md#osm-query-engines)
by `osmQuery.primaryEngine` and ignores per-integration bindings. The endpoint
names the first engine outside cooldown, or the first engine if all are cooling
down. The shared client tries subsequent engines on eligible failures.
Use the shared Overpass client for OSM queries. It tries overpass-api.de and
then overpass.kumi.systems after eligible local failures when **Allow public
Overpass API** is on (the default). With the switch off, the client and
Overpass health checks skip both hosts even in operator URLs. Neither follows
redirects. Features that can use public Overpass must disclose both sources.
Update the caller inventory in `scripts/overpass-disclosure.test.ts` when
adding a caller or a shared query helper.
See [OSM query engines](../install/configuration.md#osm-query-engines).

For `geocoding-photon`, the [preferred local geocoder](../guides/geocoders.md#choosing-between-photon-and-tachyon)
can also be Tachyon. The integration and the health probe use the applied
services. Only the provider retries on an error or empty result. It tries
the other local engine or, with Tachyon alone, an explicitly configured
non-Komoot Photon instance. Public Photon remains a default only.

| Id           | Service                          | Operator URL     | Public default                                       |
| ------------ | -------------------------------- | ---------------- | ---------------------------------------------------- |
| `overpass`   | First enabled `osm-query` engine | `OVERPASS_URL`   | `https://overpass-api.de`                            |
| `nominatim`  | `nominatim`                      | `NOMINATIM_URL`  | `https://nominatim.openstreetmap.org`                |
| `photon`     | `photon`                         | `PHOTON_URL`     | `https://photon.komoot.io`                           |
| `pelias`     | `pelias`                         | `PELIAS_URL`     | none                                                 |
| `osrm`       | `osrm`                           | `OSRM_URL`       | `https://router.project-osrm.org`                    |
| `valhalla`   | `valhalla`                       | `VALHALLA_URL`   | `https://api.stadiamaps.com` (needs an API key)      |
| `motis`      | `motis`                          | `MOTIS_URL`      | none: without one, MOTIS integrations use Transitous |
| `transitous` | none                             | `TRANSITOUS_URL` | `https://api.transitous.org`                         |

`endpointConfigKeys` maps an endpoint id to the `configSchema` property that
overrides it for this integration, for example
`"endpointConfigKeys": { "motis": "endpoint", "transitous": "transitousUrl" }`.
Validation rejects unknown ids and undeclared properties. `resolvePlatformEndpoint`
returns `{ url, source }`, with `url` without a trailing slash, or null when no
instance is set and there is no public default.

### Data sources

```ts
{
  dataSources?: Array<{
    sourceId: string;                 // stable, globally unique
    domain?: string;                  // one of `domains`; defaults to the first
    name: string;
    url: string;
    licensing: Licensing;
    attribution?: string;
    providerCountry: string;          // ISO country code
    providerPrivacyUrl: string;
    owner?: string;
    termsUrl?: string;
    methodologyUrl?: string;
    dataUseClass?: "open" | "attribution" | "share-alike" | "non-commercial" | "restricted" | "unknown";
    credentialOwner?: "none" | "instance-operator" | "openmapx-project" | "end-user";
    reviewedAt?: string;              // ISO date, YYYY-MM-DD
    commercialUse?: "yes" | "no" | "conditional" | "unknown";
    endUserExposure?: "direct" | "mixed" | "proxied" | "server-only" | "build-time";
    personalData?: boolean;
    cookies?: boolean;
    dpaAvailable?: boolean;
    /* … */
  }>;
}
```

`dataSources` is one entry per upstream API or dataset the integration touches.
It is the single home for credit and privacy metadata: the legal pages
(`/privacy`, `/terms`) and the per-result attribution chips are generated from
these entries, and the legal-table policy check fails if any
generated table cell would be empty when `pnpm check-legal-tables` runs. The `sourceId` is globally unique across all
integrations, which lets attribution be resolved by source no matter which
integration declared it. `dataSourceToAttribution()` and the framework's
contributor helpers convert declared metadata into canonical receipts. Capture
that metadata when acquiring the data; the current catalogue is not evidence
that every listed source supplied a result. Runtime integrations supply metadata
with `setDataSources` (see [Runtime data sources](#runtime-data-sources));
per-record receipts also retain exact runtime-feed and required notice metadata.

Manifest validation refuses a data-source key the schema does not name. The
credit text goes in `attribution`; `attributionText` is the name of that text
on a receipt, and a manifest entry that uses it fails validation instead of
losing the credit silently.

Use the shared [licence metadata contract](./licensing.md): scoped subjects,
registered SPDX expressions, captured custom definitions and explicit unknown
or per-item states. The host derives labels and links; data sources do not
provide scalar display labels. Preserve publisher notices and actual account
conditions separately from data grants.

An integration in several domains whose sources serve different ones sets
`domain` on each source that does not belong to its first domain. The source is
then listed under that domain's section of the legal pages. A map overlay
credits only the sources that supplied its rendered records. The built-in OpenConditions
integration sets it on every source it supplies at runtime (see below), so its
fuel feeds are not credited on the traffic overlays.

:::note[Source IDs connect manifests to results]
A provider resolves each result's exact `sourceId` against metadata captured
before acquisition and retains the resulting receipt with the record. Rendering
uses that receipt, never today's manifest entry. Keep `sourceId` values stable
so new acquisitions and source/privacy disclosures identify the same supplier.
:::

### Captured contributor contract

Canonical `Attribution` is defined in `@openmapx/mobility-core/attribution`:

```ts
interface Attribution {
  sourceId: string;
  name: string;
  url?: string;
  licensing?: Licensing;
  attributionText?: string;
  publisher?: { name: string; url?: string };
  retrievedAt?: string;
  notes?: string;
}
```

A record carries `contributors?: readonly Attribution[]`. A supplied array,
including `[]`, is authoritative. Only `undefined` means unavailable captured provenance. `parseContributors(unknown)` accepts a validated array or
its JSON encoding and returns a copied snapshot; malformed input returns
`undefined`, while `"[]"` returns `[]`. Unknown provenance stays unknown. A
missing exact source/feed identity must never expand to every source in an
integration or domain, or be guessed from an ID prefix. A proven uniform
single-supplier acquisition can stamp that supplier at its adapter boundary.

Use `snapshotContributors`, `withContributors`, `contributorsForRecords`, and
`withFeatureContributors` from `@openmapx/integration-framework` in built-ins.
The same portable helpers are exported from
`@openmapx/mobility-core/contributors`. They copy metadata, including publisher
objects, and preserve distinct notices/URLs/licenses from the same `sourceId`.
Do not deduplicate by source ID alone. Keep mandatory redistribution notices
with the supplying dataset. Resolve a catalogue child's explicit canonical
parent credit identity when the producer contract establishes that relationship;
never infer the parent from a name or remove its notice.

Capture metadata **before the first await for acquisition**, then stamp returned
records before caching, validation, deduplication, truncation, or publication.
For known IDs use `resolveIntegrationContributors(ctx, sourceIds)`; when a
backend/feed is identified only by the response, a built-in captures a resolution
catalogue with `captureIntegrationContributorCatalogue(ctx, domain)` before
awaiting, then uses `resolveCapturedContributors(catalogue, integrationId, evidence)`.
The SDK's `resolveIntegrationContributors` resolves only the integration's own
manifest sources; the catalogue helpers read other integrations and the host's
attribution index, so they are not part of the SDK.
That catalogue is a lookup, never a display union. Its single-declared-supplier
compatibility option requires a proven uniform adapter. Registry reloads and
new responses must not rewrite old cached record or tile generations.

Road-condition events follow the same contract. Their trusted provider acquisition
captures exact source or explicit parent receipts before awaiting; paginated
OpenConditions reads capture each page independently. Source allowlisting and
routing rights remain separate, live policy checks. GeoJSON, the core API reader
and derived navigation alerts carry the receipts, including native `[]`.
Rendering and locale/style republishing use those stored receipts only. Historical
events without them may use their recorded `attribution` as bounded compatibility;
a source ID alone cannot reconstruct a publisher or today's required notice.

Reviews and review aggregates carry their own `contributors`. The shared
`captureReviewProviderContributors` wrapper snapshots declared metadata before
each read, resolves the returned exact `source` (or the proven provider ID), and
clones results before caller caches. Supplied receipts, including `[]`, remain
authoritative; an item's content licence is not replaced by service metadata.
Review orchestration applies this wrapper before API/UI consumers receive the
results. Deduplication and display union only retained reviews or the displayed
aggregate; disabled providers or catalogue changes cannot relabel cached content.
Cache namespaces must distinguish captured results from older receipt-less data.

Compute result-envelope credits from the final retained records. A discarded
duplicate contributes nothing; an actually merged field or external identity
keeps its supplier's receipt. Clone cached bases before applying enrichment or
realtime deltas. DTOs, validation, offline copies, GeoJSON and MVT must retain
these snapshots. Records carry their credits only in `contributors`; the
envelope's `attributions` is the union computed from the retained records.

Mixed records also carry `fieldContributors`, keyed by displayed fields such as
`name`, `externalIds.wikidata`, or a structured container. Use
`contributorsForRecordFields(record, displayedFields)` to project only fields
actually displayed. With no field map it uses the record receipt as a legacy
boundary; with a field map, a missing field stays unknown. An explicit container
key certifies its child tree, and the nearest child entry overrides it, including
`[]`. `captureFieldContributors(record, field, targetField?)` copies the entire
winning container tree when moving or replacing a field; copying just the
parent would lose authoritative empty children. Facts/photos keep item receipts
and filtered views union only represented items. A Commons photo also needs its
own author, license and file-page identity; a Wikimedia publisher receipt cannot
substitute for that per-file metadata. Recover missing metadata or defer that
file while keeping valid cached receipts.

Acquisition boundaries inside providers own their receipts too: a wrapper cannot
stamp today's catalogue onto an already cached hotel offer, tide prediction or
observation. Independently refreshed fields retain their own `fieldContributors`.
Availability receipts remain separate from quote receipts. Derived values, such
as detours or animated positions, retain the receipts of their actual inputs;
prepare animation ownership once per update rather than recalculating it in
frame callbacks. Marker, label and popup channels project their own fields.

OpenConditions expanded readings carry a bounded captured `provenance` credit
snapshot, independently of the feature and current source catalogue. Their
`contributors` source IDs identify fusion participants for filtering; they are
not historical credit evidence. Preserve distinct captured snapshots from the
same source ID and use the selected reading's capture for its displayed values.

Saved places and labels use the focused `@openmapx/core/saved-place-contributors`
contract: bounded `name`, `address`, `lat` and `lng` field receipts persist through
storage, offline mirroring, sharing and GPX/KML/GeoJSON export and import.
User edits clear ownership only for values that actually change. Static files
retain complete notices and links alongside portable metadata; their credits
must remain meaningful without a running OpenMapX instance.

Contributor metadata is data, not executable presentation or permission. Host
renderers use the shared credit HTML builders/sanitizer; names are text, only
allowed markup and HTTP(S) links survive. Parsing a receipt establishes its
shape, not HTML safety or a new source's privacy/rights clearance. Static
upstreams still require manifest source/privacy metadata and source-ID-keyed
localized disclosures. A producer's selected display lineage must not replace
its broader rights/audit dependency set.

Catalogue branding carries `DataSourceBranding.catalogueLogo = { qid, file }`
as a captured selection, with separate `catalogueLogo.qid` and
`catalogueLogo.file` field receipts. It is not permission to construct a Commons
image URL. `gapFillBranding` preserves supplier images and labels; the shared
`BrandMark` resolves the selected file through `useBrandLogoAttribution`, using
the same per-brand/file query cache and metadata checks as place-header logos.
Missing, mismatched or incomplete metadata keeps the fallback initial. Only a
displayed logo contributes its selection receipts and image-bound creator,
licence and file credits; loading errors remove those image credits while
retaining displayed name/color ownership. Interactive rows place file credits
outside their button, and catalogue content credits join the panel's shared
footer. Fuel, charging and parking use this common contract.

### Reviewed placement of current credits

Use the [shared attribution placement contract](./licensing.md#attribution-placement). Producer-captured per-binding source/product policies override reviewed exact licence defaults. The host renders permanent notices and one-action full details uniformly on map, content and image surfaces; do not infer placement from source names or hide mandatory notices using `maxVisible`. Preserve actual authors, publishers and API branding with each record/view.

### Readable credit details

The host keeps structured captured identities and licence bindings alongside the
sanitized complete notice. `projectAttributionPresentations` groups equivalent
source identities without discarding distinct destinations, supplied notices or
grants. Its `details` projection feeds the shared credits dialog: source headings,
content licences, provider notices, and separate software/service rows. Placement
policy reasons and acquisition diagnostics are not display credit copy. Never
reconstruct this view by concatenating source names and all binding subjects.

For file metadata, keep source/acquisition descriptions separate from required
permission, copyright and restriction notices. Commons `Credit` supplies
`PlacePhoto.sourceDescription`; explicit `Attribution` still replaces the default
artist/source credit. A repeated `UsageTerms` label may be omitted only when its
canonical grant matches; every supplied source/rights link is retained. Captured
receipts preserve the original source evidence. The photo UI may omit optional
public-domain acquisition prose, while explicit required attribution, custom
credits and unresolved file requirements remain available in their required
presentation. Compact image credits link creator, file and licence rather than
printing raw archive URLs.

### Runtime data sources

Some integrations front an upstream whose feeds change without an OpenMapX
release. Such an integration sets `"runtimeDataSources": true` in its manifest,
leaves `dataSources` out, and supplies the list from code:

```ts
export async function setup(ctx: IntegrationContext) {
  const accepted = ctx.setDataSources(await loadSourcesFromUpstream(ctx));
  serveOnly(accepted);
}
```

Manifest validation rejects the flag next to a non-empty static `dataSources`
list. `setDataSources` throws for an integration without the flag. Each source
in the list is validated like a static entry, with `validateDataSource` from
`@openmapx/integration-framework`: the required fields must be present and
`domain` must be one of the manifest's `domains`. Unlike a static entry, a
runtime source keeps its credit when it carries a key the schema does not name;
the key is dropped. The host drops an invalid
source, a repeated `sourceId`, or a `sourceId` another live integration already
declares, and logs a warning that names it (and, for the last, both
integrations). It keeps the rest. At startup and reload the host reserves static
IDs from all validated incoming manifests before setup begins, even if a runtime
source is registered before its static owner loads.

`setDataSources` returns the accepted list. A dropped source is neither
credited nor gated by the data-use policy, so the integration serves records
only of the sources in the returned list, never of the list it passed. The mock
context of `@openmapx/integration-framework/testing` applies the same rules
within one integration.

The accepted list replaces `manifest.dataSources`. From then on:

- `GET /api/integrations` serves it, so legal catalogues show it within one
  registry poll. Existing displayed/cached results keep their captured receipts.
- The attribution index is rebuilt from the live registry for future acquisition
  snapshots; it must not rewrite earlier record or tile receipts.
- The data-use policy is re-evaluated. Its rules match on `commercialUse`, so
  a source the operator's policy excludes is excluded as soon as it appears.

Call `setDataSources` again whenever the upstream list changes. A reload
re-reads the manifest from disk, so each new generation starts with an empty
list and must supply its sources again. During reload the host reserves the
incoming static IDs first, then accepts each runtime ID for one owner in setup
order. A source can move between integrations in the same reload. The retired generation's list is never
served or indexed.

The legal tables need a purpose and the data sent for every source. A runtime
integration can't key these strings by `sourceId`, so it provides one entry per
domain under `dataSources` in `strings/<locale>.json`. The keys have the form
`domain:<domain>`:

```json
{
  "dataSources": {
    "domain:road-conditions": { "purpose": "…", "dataSent": "…" },
    "domain:fuel-stations": { "purpose": "…", "dataSent": "…" }
  }
}
```

`pnpm check-legal-tables` requires a complete entry and a legal section heading
for every declared domain. It rejects any other key. The other manifest gates
(`check-feed-ids`, `check-data-flows`, `check-credential-keys`,
`check-legal-urls`) name a runtime integration in their output instead of
reading its sources. Because the hosts it contacts are not declared,
`check-data-flows` holds its code to the allowlist and checks its media hosts
as server-only. `check-credential-keys` fails a credential-keyed integration
that sets the flag.

A typical runtime integration polls its upstream service's source-list endpoint
during `setup()` and on a periodic timer, mapping each upstream feed into a
`DataSource` record before passing the list to `ctx.setDataSources()`:

- the upstream feed id becomes `sourceId` and its homepage becomes `url`;
- licence, attribution text, terms and privacy URLs carry over;
- upstream rights map to `commercialUse` and `redistribution` (with share-alike
  or conditional terms captured as usage conditions);
- `providerCountry` carries the feed's ISO country code (or `EU` / `INT`);
- `dataFlow` is `server-only` when the integration reads the upstream service
  from the backend rather than from browsers.

When an upstream exposes multiple scopes (such as public versus operator scope),
the integration passes only the feeds actually readable in the active scope, so
legal tables and attribution reflect what can be served, and omits any record
whose contributor is missing from the accepted list. For a complete worked
example of a multi-domain runtime integration, see the
[OpenConditions repository](https://github.com/OpenConditions/openconditions).
The providers serve only the sources the host accepted (see above).
A record placed with a third-party location table (`location.locationTable`)
also credits that table under the record's feed id; see
[Location tables](./licensing.md#location-tables).

Its `domain:<domain>` strings describe what each domain's sources receive in
general terms, without naming a source, since the instance decides its feeds.
Revisit them whenever OpenConditions adds on-demand sources to a domain: the
road-conditions string states that none fetch on demand today.

`setup()` waits up to three seconds for the first list before it registers the
providers, so credits and legal pages are complete once the providers serve. If
the instance is unreachable, the providers still register. The list follows
once a read succeeds; a failed read is retried after 30 seconds and keeps the
last good list. The outage is logged once, and so is the recovery.

The providers fail closed. Until the first list arrives, the data-use policy
has nothing to gate, so they serve nothing:

- a road display or flow read is empty;
- a routing read rejects, as it does when OpenConditions is down;
- a fuel search returns no stations and is marked `partial: "unavailable"`.
  The `data-source` route never caches a partial answer, and the client asks
  again a few times in the next seconds. Zooming in would not help, so the fuel
  list does not suggest it; it does for `partial: "area"`, which the provider
  sends when OpenConditions reports incomplete coverage or the read stops at
  its station cap.

For JSON road flow and flow along a route, the host omits a segment if its
source or any field contributor is excluded. Both server caches use the policy
revision, so the next request to the server sees the change. Browsers can
reuse a successful `/flow` response for up to 60 seconds.

For road flow, `RoadFlowSegment.los` accepts `free_flow`, `heavy`, `queuing`,
`stationary`, `blocked` and `unknown`. Use `blocked` for a reported road closure.
A stopped queue is `stationary`, even at zero speed. Where observations overlap,
a closure takes precedence on the route. Both the overlay and route bands show
it in dark red even when a speed reading is present.

After the first list, a feed record whose source is not listed is left out.
This also holds for a feed a later refresh drops. Crowd and federated road
reports are not catalogue feeds and pass. Fuel credits that a record carries
without a link take the `homepage` from the live list.

## The integration context

When the host calls `setup(ctx)`, it passes an `IntegrationContext`: the
integration's entire interface to the platform. The integration never imports the
API server, the database driver, or Redis directly; it uses the context, which
the host backs with concrete implementations. The structural definition lives in
`packages/integration-framework/src/context.ts`.

`IntegrationContext` is the public contract that `@openmapx/integration-sdk`
exports. Built-in integrations receive a `HostIntegrationContext`, which extends
it with the members only the built-in orchestrators use: the attribution index,
provider health, metrics, the cursor codec, disclosures, the event bus, peer
discovery, provider order and the data-use policy across all integrations. An
installed integration receives a frozen object with exactly the public members,
whose data-use policy lists only its own sources. This is the contract, not an
isolation boundary: installed code runs with full access to the process (see
[Built-in versus installed](#built-in-versus-installed)).

### Identity and configuration

```ts
interface IntegrationContext {
  readonly id: string;
  readonly manifest: IntegrationManifest; // the parsed manifest
  readonly config: Record<string, unknown>; // resolved config (cascade applied)
  // …
}
```

`config` arrives fully resolved: every layer of the cascade has already been
applied, so the integration reads plain values and does not concern itself with
where they came from.

### Services available to integration code

```ts
interface IntegrationContext {
  readonly http: HttpClient; // fetch wrapper with optional Redis caching
  readonly cache: CacheClient; // namespaced KV (int:<id>:<key>) with withCache()
  readonly db?: DatabaseClient; // when the manifest requires postgis or ships migrations
  readonly log: Logger; // tagged structured logger
  readonly secrets: SecretsClient; // decrypted vault access
  // …
}
```

- **`http`** is a small client over `fetch` that can transparently cache GET
  responses in Redis when the call opts in with a TTL.
- **`cache`** is a key-value store namespaced per integration (`int:<id>:<key>`),
  with a `withCache(key, ttl, fn)` read-through helper. Namespacing means one
  integration cannot collide with another's keys.
  Use `withCache` for provider acquisition: the host captures an invalidation
  epoch before the read/loader and atomically refuses a fill whose epoch changed.
  Direct `set` captures its invocation epoch, so it cannot identify a provider
  request that began earlier. HTTP GET caching uses the same acquisition fence.
  An entry that several callers share holds only what the upstream returned;
  add caller-specific values, such as the distance from the caller to a tide
  station, to a copy at the route.
- **`db`** is present when the manifest requires the `postgis` service or
  declares `database.migrations: true`; otherwise it is `undefined`.
  `execute` runs one statement on the request-path pool, which ends it after
  five seconds. `transaction(fn, { timeoutMs })` runs `fn` in one transaction
  on a separate pool of two connections that all extensions share: it commits
  when `fn` resolves and rolls back when it rejects. When the wait for a
  connection, `fn`, a statement or a pause between statements outlasts
  `timeoutMs` (default 30 seconds, from 1 second to 15 minutes), the
  transaction rolls back and the call rejects with `ProviderTimeoutError`;
  after a wait for a connection, its message says so. Once `fn` has resolved,
  the COMMIT decides the outcome, even past `timeoutMs`, so a
  `ProviderTimeoutError` always means nothing was committed. An integration's
  transactions run one at a time, in the order it called them, so one
  integration cannot hold both connections; `execute` calls do not wait for
  them. A `transaction` called inside another one's `fn` is refused at once:
  use the `tx` passed to `fn`. An integration that ships migrations owns the
  schema in `db.schema` (`ext_` and its id with `-` as `_`). In both methods
  its search path is that schema, then `extensions`, where PostGIS lives, so
  `geometry` and `ST_*` work without a prefix; `public` is not on it, and
  platform tables are named with their schema, as in `public."user"`. Such a
  client refuses to run while the schema is missing, and refuses every call
  once the integration's data was removed. Calls made after the integration
  was unloaded, for example from a shutdown handler, still run, with one
  warning per method.
- **`log`** is a structured logger tagged with the integration id.
- **`secrets`** retrieves a decrypted credential from the vault.
- **`getProviderOrder(domain)`** (built-ins, on `HostIntegrationContext`)
  returns the operator's configured order for
  an orchestrator; installed providers use the same selection, ordering,
  attribution and display paths as built-ins. Calls into providers have host
  timeouts and carry the integration id in their async logging context.

#### Database migrations

An integration that declares `database.migrations: true` ships SQL files as
`migrations/NNNN_name.sql`: four digits, then lowercase letters/digits joined by
`_`, matching `MIGRATION_NAME_PATTERN`. Number from `0001` without gaps or repeats.
The API applies them at every start and reload, before it imports the
integration's code and outside the 60-second load budget, with the API's
database role:

These own tables live in `extensionSchemaName(id)` (`ext_` plus the id with
hyphens replaced by underscores). They are outside the platform's drift gates
and released-migrations lock and inside the whole-database backup. Migrations
are forward-only and run without the ordinary statement timeout; their separate
lock and transaction deadlines still apply.

- The files apply in the order of their numbers, each once. All files a start
  applies run in one transaction: if one fails, none of them is applied. Each
  applied file is recorded with its SHA-256 in `public.extension_migration`.
- An applied file never changes ("Migration `<name>` of `<id>` changed after it
  was applied"), and a new file is numbered above every applied one
  ("... is older than a migration that was already applied"). Fix a mistake
  with a new file.
- The first run creates the schema `ext_<id>`. The migration session's search
  path is that schema, then `extensions`, so unqualified names are created and
  found in the schema; a `RESET ALL` or `SET search_path TO DEFAULT` in a file
  returns to it. `public` is not on the path; name platform tables with their
  schema. The settings a file changes end with the file: before the API's own
  statements and the next file run, every setting returns to the session's.
- A file runs as one string through PL/pgSQL `EXECUTE` inside the migration
  transaction. Comments, `$$`-quoted function bodies and `DO` blocks work as
  usual. The error of a failing statement names the file and, where
  PostgreSQL reports a position, its line. The file's text is one value sent
  to the server, so it must stay below PostgreSQL's 1 GB limit for a value;
  split a bulk load into several files. A file may not contain `COMMIT`, `ROLLBACK`, `BEGIN`, `SAVEPOINT` or other
  transaction control, also not inside a `DO` block, nor a statement that
  cannot run inside a transaction or function, such as
  `CREATE INDEX CONCURRENTLY`, `REINDEX CONCURRENTLY`, `VACUUM` or
  `CREATE DATABASE`. Use a plain `CREATE INDEX`. `COPY ... FROM STDIN`, which
  `pg_dump` data files use, is not available either; load data with `INSERT`.
  A file may not change the role, create extensions or create schemas other
  than its own, and it must not change `lock_timeout` or
  `transaction_timeout`. Create objects only in the integration's schema:
  a table, function or other object a file creates in another schema, such
  as `public`, escapes the foreign-key check below and is not removed with
  the integration's data.
- Deferred constraints are checked at the end of each file, so each file must
  leave its rows consistent; a file that relies on deferring a check within
  itself sets `SET CONSTRAINTS ... DEFERRED` at its start.
- After each file, the foreign keys of the whole schema are checked:
  - A key to a table outside the schema, such as `public."user"(id)`, must be
    `ON DELETE CASCADE`.
  - A table of the schema that such a cascade deletes rows from, directly or
    through further cascades, may only be referenced by keys that are
    `ON DELETE CASCADE` as well.

  `SET NULL`, `SET DEFAULT`, `NO ACTION` and `RESTRICT` are refused for these
  keys, with a message that names the file, the key, its table and the
  cascade that reaches it. Use `ON DELETE CASCADE`, or store the id without a
  foreign key and erase the rows through the subject-data handler. Keys
  between tables no such cascade reaches are not restricted. A key on or to a
  partitioned table is judged for each partition, because a cascade may reach
  one partition without its parent. While the schema's keys change only
  through the integration's own migration files, this guarantees that no
  foreign key of the schema makes deleting a row outside it, such as an
  account, fail. It judges foreign keys only: a trigger, rule or check
  constraint of the integration that fails on such a deletion still makes it
  fail. Objects a file creates outside its schema are not judged at all, and
  neither are keys that reach the schema another way: a key that another
  integration runs into this schema's tables from its own migration files
  (`ALTER TABLE ext_<this integration's id>.…`), or one created through
  `ctx.db` at run time. When such a key refuses an account deletion, the
  deletion fails and the account stays unchanged: the API logs the key, its
  table and schema, raises an attention item naming the extension, and
  answers the request with `409` `EXTENSION_BLOCKS_ACCOUNT_DELETION`. The item
  resolves itself at the next daily check once the key no longer refuses a
  deletion (dropped, or changed to `ON DELETE CASCADE`).

- A migration waits at most 120 seconds for each lock, including the lock
  that keeps two runs of the same integration apart, and all files of a start
  run at most 30 minutes in all. Both limits are set on the database session
  as well, so the server ends a migration whose API process went away and
  releases its lock. A file that changes them loses this protection: one
  that turns `transaction_timeout` off is, if the API dies, no longer
  bounded by the server, and its statement runs on until it ends. A stop
  request, during start-up or while a reload is migrating, cancels running
  migrations, and the migrations of the integrations that would follow do not
  start.
- When a file fails or a limit is reached, everything is rolled back. An
  installed integration is then left out with phase `migrate`, and a built-in
  fails as well; fix the file and install the integration again.
- When a version that applied more files is rolled back to an older one, the
  older one still loads, and the admin attention list shows
  `integration-schema-ahead:<id>` ("... runs against a newer database schema")
  until a version that ships all applied files loads.
- Removing an integration with its data drops `ext_<id>` with everything in it
  and its rows in the platform's bookkeeping tables. A removal waits for a
  migration of the same integration that is running.

Migrations run with the API role's rights: a file can read and change every
platform table it names explicitly. Install only extensions you trust.

#### Shared and local caches

Redis owns shared results, distributed refresh leases and quota counters. A
process-local LRU is only a disposable copy or a bounded lookup optimization;
it does not coordinate workers or enforce upstream quotas.

`cache.onInvalidate?.(listener)` is the host administration notification port.
Registration immediately reports `{ available: boolean }` and returns an
unsubscribe function. Clear local copies and advance their fill generation on
every event. While unavailable, bypass local reads and writes. Unsubscribe on
shutdown, and prevent an old pending response from repopulating retired state.
Clients without host administration, such as CLI/test fixtures, may omit this
capability.

Admin cache clears notify affected integration scopes before and after Redis
SCAN/UNLINK deletion, including when Redis is not configured. A targeted glob
conservatively flushes the whole overlapping integration's local copies; Redis
deletion retains its exact scope. Redis Pub/Sub propagates notifications across
API workers asynchronously. A disconnect or heartbeat timeout clears and disables
local copies; subscription acknowledgement clears them again before reuse. This
is not a linearizable cross-worker read barrier: notifications are asynchronous
and Pub/Sub can lose messages during a connection failure.

A shared epoch and renewable clear leases under `openmapx:cache-control:` fence
old fills and writes during concurrent clears. These control keys are outside
the disposable `int:`/`cache:` prefixes. New callers use the current epoch in
their single-flight identity, so they do not join pre-clear work. Redis control
operations have a three-second deadline. A failed epoch capture skips the shared
write; a failed clear control operation fails the clear request. These fences
apply to host HTTP/cache acquisition, not the separate quota runtime's policy.

When `withCache` does not fit, for example when the TTL depends on the result
(a shorter one for "not found") or for additional derived entries, capture a
writer before acquisition with `const writer = await captureCacheWriter(ctx.cache)`
from `@openmapx/integration-framework`, and call
`writer.set(key, value, ttlSeconds)` after the upstream await. On a managed host
it uses `ctx.cache.captureWriter()`, which retains the original administrative
invalidation fence. A direct `ctx.cache.set` captures its fence only when that
write starts, so after an upstream await it can refill a namespace an admin
cleared during the request. If the capture fails, the writer stores nothing:
the fence is never recaptured after acquisition. Hosts without shared cache
administration, such as CLI and test fixtures, have no fence to capture, and
the writer writes to their cache directly.

Shared packages that receive an integration's cache use the same writer:
`@openmapx/mobility-core/cache` exports `captureCacheWriter`, which the
framework re-exports, because mobility-core cannot depend on the framework.

`pnpm check-integration-cache-writes`, part of `pnpm check:policy`, refuses a
direct `set` on an integration cache, before or after an await, since a helper
that wraps the write hides the await. It scans `integrations/`,
`packages/integration-framework/src`, `packages/mobility-core/src` and
`packages/noaa-coops-data`. It also refuses `withCache(cache, …)` from
`@openmapx/core`, which writes without the fence. The fenced `withCache` from
`@openmapx/mobility-core/cache` delegates to `cache.withCache` and is allowed.
The gate lists the files allowed to keep a direct write, each with its reason,
such as an in-memory map named `cache` or a write that stores no upstream
result, and the exact number of writes each may hold.

The writer fences the captured Redis invalidation epoch; callers must also guard
local state/lifetime through `onInvalidate` and disposal. It does not create a
linearizable cross-worker read barrier. Shared cache reads must retain the
acquisition's original receipts and expiry.

The server uses `lru-cache` for four stores. Limits are entry budgets, not heap
byte guarantees. Reverse-city and reverse-country stores cache successful
negative results; transport failures are not cached. Reads update eviction recency without extending the fixed TTL.

| Store                     | Maximum entries | Freshness                      |
| ------------------------- | --------------: | ------------------------------ |
| Mobility reverse-city     |           4,096 | 24 hours                       |
| Geocoding reverse-country |           4,096 | 24 hours                       |
| GBFS resolved coverage    |          10,000 | 5 minutes                      |
| Geocoding autocomplete L1 |           1,000 | Soft: 5 minutes; hard: 2 hours |

Autocomplete serves soft-stale values while refreshing in the background and
evicts them at the hard deadline. Its L1 belongs to one integration setup.
Geocoding shared keys hash the current configuration, provider declarations and
resolved service bindings, without exposing credential text. The host captures
immutable resolved bindings for each loaded integration generation; those internal
snapshots are not exposed by runtime metadata. Country lookups capture the
Nominatim endpoint, and GBFS coverage keys include both system ID and discovery
URL.

A second tier of services is optional: present in production and sometimes
absent in tests and CLI scripts. Consumers must define whether absence is safe
for their upstream policy:

```ts
interface IntegrationContext {
  readonly upstreamRuntime?: UpstreamRuntime; // distributed cache/lease/quota
  // …
}

interface HostIntegrationContext extends IntegrationContext {
  readonly attributionIndex?: AttributionIndexHandle; // resolve sourceIds + MOTIS feeds
  readonly providerHealth?: ProviderHealthHandle; // record latency/outcome; cooldowns
  readonly metricsRecorder?: MetricsRecorder; // OpenTelemetry per-call counters
  readonly cursorCodec?: OpaqueCursorCodec; // signed, purpose-scoped cursors
  // …
}
```

The host-context members let a built-in orchestrator skip a provider that is in
a failure cooldown, record per-call latency and outcome, and resolve attribution
rows without the framework taking a compile-time dependency on the API server
(they are declared as structural interfaces and injected by the host).

`upstreamRuntime` is the production primitive for quota-bound acquisition. Its
cache returns `fresh`, `stale`, `stale-if-error`, or `miss`; a refresh lease is
owner-released; and all named quota windows are checked and consumed atomically.
Do not replace it with process-local maps or counters in production. Redis
failure must never become unmetered upstream use: deny a new quota-consuming
refresh, or, where a refusal would take a core feature down, count the same
windows in process with `createLocalQuotaMeter` until the store returns
(that count starts over when the API restarts). Eligible stale data may still
be returned with its original evidence time.

#### Shared request admission

`upstreamRuntime.admitSharedRequest?({ scope, key, policy?, signal? })` is a
separate opt-in capability for upstream identities shared across integrations.
`scope` and `key` are nonempty strings supplied by the consumer; the
host hashes them into `upstream-shared:` keys outside integration cache scopes.
Choose the identity from the upstream's actual quota boundary. Do not include
integration IDs, result receipts, bounding boxes or reload generations when
those do not change that boundary. Result-cache identity may need those values
even though admission identity must omit them.

A numeric `policy` contains `id`, `limit`, `durationMs` and `minIntervalMs`.
Admission atomically checks a shared cooldown and the policy's counter/spacing
using Redis time. The window starts on its first admitted request; each policy
ID has its own counter and spacing, while cooldown is shared by the whole
`scope`/`key`. Allowed decisions return `remaining` (or `null` without a numeric
policy); denials identify `spacing`, `quota`, `cooldown` or `store_unavailable`
and return `retryAfterMs` where known. Calling without `policy` checks cooldown
without inventing numeric quota counters.

`deferSharedRequests?({ scope, key, delayMs, signal? })` extends a shared cooldown
without shortening an existing one. Both methods support caller cancellation
and bound each store operation to three seconds. A dispatched Redis command
cannot be recalled: cancellation/timeout may leave a conservative reservation or
cooldown, but its late result must not admit the retired caller or publish data.
Admin cache clears target `int:*` / `cache:*`, preserving shared admission keys.
An explicit store wipe, including CLI `cache clear --all` (`FLUSHDB`), removes
them.

This capability does not change existing `read`/`write`, lease or `consumeQuota`
consumer policies. Consumers decide whether spacing can wait, whether failures
may use eligible stale evidence, and whether an absent runtime is allowed. A
supplied but unavailable admission runtime must never silently become local
quota enforcement. It cannot count traffic from external applications that
reuse the same upstream client identity outside the shared store.

The Entur clients require both admission methods and working Redis for fresh
Journey Planner requests. Their identity is upstream origin + client name + API
family, with separate trip/other classes and family-wide cooldown. Other Entur
APIs have no numeric policy: only an entirely absent runtime permits a bounded
per-client observed cooldown fallback. The
[Entur runtime guide](https://github.com/OpenMapX/openmapx/blob/main/packages/entur-client/README.md)
documents those limits and the separate national-situations cache contract.

`http.get()` and `http.post()` return bounded JSON and reject a non-2xx answer
with `FetchJsonHttpError` from `@openmapx/core`. It carries `status` and the
`Retry-After` delay as `retryAfterMs`, so provider failure classification can tell
authorization, quota and upstream failures apart. Its message never contains the
URL, because provider keys often sit in the query string. Both methods append
`params` to the query string.

Use `http.getResponse()` or `http.postResponse()` for JSON when status or
allowlisted rate-limit headers matter, `http.getBytes()` for buffered binary
payloads, and `http.getText()` / `http.postText()` for XML or other text.
`postText()` sends its string unchanged; set the request `Content-Type` in
`headers`. Unlike `get()` and `post()`, these methods return a non-success
status instead of throwing for that status. JSON methods still require a valid
JSON body. Text and streaming methods return bounded error bodies regardless of
their media type, so callers can handle a plain-text 404 from a JSON endpoint.
For `getText()`, `postText()` and `getStream()`, optional `successStatuses` narrows
which statuses require the success `contentTypes` allowlist. It must be a nonempty
list of integer 2xx statuses; omission preserves validation for all 2xx responses.
For example, `[200]` lets a caller classify a headerless 204 or plain-text 201
before decoding. By default, all statuses retain the same byte ceiling and body
deadline. For metadata-only error classification, `discardErrorBody: true` cancels
unsuccessful bodies immediately and returns an empty body with the status and
selected headers. This lets a caller honor `Retry-After` on a non-JSON, oversized
or stalled HTTP 429 without consuming its body. Successful bodies retain all media,
byte and deadline checks. JSON and byte methods ignore these two options and
retain their existing media validation.

Every response method requires `maxBytes` and an exact `contentTypes` allowlist.
`fallbackContentType` applies only when the upstream omits `Content-Type`, and
must itself be allowlisted. The byte ceiling checks declared size and actual
decoded response bytes, including error bodies unless explicitly discarded.

`http.getStream()` returns `{ status, headers, stream }`, where `stream` is a
pull-driven `ReadableStream<Uint8Array>`. Consume or cancel it; the host retains
the byte ceiling and combined caller/timeout signal through the entire body.
Consumer cancellation, timeouts and rejection of a response cancel its upstream
reader. This allows archive downloads to stream to disk without buffering them.

Use `redirect: "error"` to reject redirects or
`redirect: { allowedHosts: ["downloads.example.org"], follow203: true }` to
follow explicitly trusted targets. Host entries accept exact hostnames or
`*.example.org` suffixes. `follow203` opts into APIs that use 203 with `Location`;
`maxRedirects` optionally lowers the default limit of eight. Every redirect is
checked, and the original timeout covers the whole chain and body. Standard
authorization, cookie and proxy-authorization headers are removed permanently
after a cross-origin hop; same-origin redirects retain them. Trusted redirects
reject HTTPS-to-HTTP downgrades and URL credentials before contacting the target.
Omitting `redirect` follows redirects, unless a caller header falls outside the
representation headers (`Accept`, `Accept-Language`, `Content-Type`,
`If-None-Match`, `If-Modified-Since`) and `User-Agent`. Such a header may carry a
credential, for example `x-api-key`, so the request then refuses every redirect.
`get()` and `post()` apply the same rule.

#### Choosing the HTTP path

Server-side integration code and the shared provider packages use one of three
paths:

- **`ctx.http`**, or an `HttpClient` injected from it, for credentialed requests,
  quota-bound acquisition, binary, streamed or tile responses, and whenever the
  status or response headers matter.
- **`fetchJson`** from `@openmapx/core` is accepted for simple, public, unkeyed
  JSON from a fixed provider host.
- **`safeFetch*`** or `mobilityHttpTransport` supplies feed-specific mirror
  authorization, final-URL metadata and download helpers for URLs from data,
  users or operator configuration. `ctx.http` also accepts configurable public
  destinations under the guard below.

`ctx.http` validates HTTP(S), rejects URL credentials, refuses every non-public
literal or resolved address using the same classification as `safeFetch*`, pins
checked DNS answers to sockets and rechecks every redirect. Connections are pooled
per integration generation; each new socket resolves and checks DNS again, and
unloading or reloading the integration closes its pool. This includes
loopback, link-local, private, unique-local, CGNAT, multicast and unspecified
addresses. Refusal is a typed `HttpDestinationError` with stable
`code: "HTTP_DESTINATION_REFUSED"` (also exported from the SDK's `errors`
subpath), with `reason: "policy" | "resolution"` to distinguish a destination
policy refusal from a resolver failure. Check its code across separately bundled code. Errors omit the URL
and credentials. These HTTP helpers do not sandbox trusted integration code.

For installed integrations, only enabled, declared and resolved services delivered
by the same extension package are exempt. The host matches the agent-recorded
extension owners; missing ownership grants no exemption. Requiring a core service
(including API, operations agent, data-manager, Redis or PostGIS) or another
package's service does not authorize private access. Built-ins retain access to
their enabled resolved requirements. The host also explicitly preserves these
built-in operator backends, scoped to the named integration:

- `routing-valhalla`: `endpoint` and `VALHALLA_URL`.
- `routing-brouter`: `endpoint`.
- `transit-motis`: `endpoint`, `transitousUrl`, `MOTIS_URL` and `TRANSITOUS_URL`.
- `bike-sharing`, `car-sharing` and `scooter-sharing`: `MOTIS_URL` and
  `TRANSITOUS_URL` for their shared rental clients.
- `transit-otp`: `endpoint`, or its local `http://localhost:8090` default.
- `routing`: `DATA_MANAGER_URL`, or its local `http://localhost:4000` default.
- `geocoding-entur`: `endpoint`; `transit-entur`: `journeyPlannerEndpoint`,
  `vehiclesEndpoint`, `geocoderEndpoint` and `nsrEndpoint`; `live-transit-entur`:
  `journeyPlannerEndpoint` and `vehiclesEndpoint`.
- `transit-opentransportdata-ch`: `ojpEndpoint`, `ojpFareEndpoint`,
  `fallbackEndpoint`, `gtfsSaEndpoint`, `gtfsRtEndpoint`, `siriSxEndpoint`,
  `siriSxUnplannedEndpoint` and `formationEndpoint`.
- `overlay-nautical`: `seamarkTileBase`, `depthWmsUrl`, `gebcoWmsUrl`,
  `noaaWmsUrl`, `kartverketWmsUrl` and `harbourApiUrl`.

These are exact host allowances built from the generation's resolved settings
and environment, not request-level bypasses. Installed integrations cannot gain
them by choosing a built-in id or declaring arbitrary configuration. Redirect
targets still need to pass the destination policy. A redirect into an exempt
host is allowed only from another exempt host. Credential-bearing
requests refuse redirects unless response methods explicitly allow trusted hosts.

Never use raw `fetch` in server-side integration code or the shared provider
packages, apart from listed local-service probes. The `raw-fetch` rule also covers
direct runtime imports of `http`, `https`, `http2` (including their `node:` forms),
`undici`, `axios`, `got` and `node-fetch`, including literal loads through
`process.getBuiltinModule`. Type-only imports are allowed. `pnpm check-provider-http`
enforces this rule. Its exception lists in `scripts/check-provider-http.ts` name
each remaining site with its reason. The same check refuses a coordinate that
falls back to zero (`lat ?? 0`), which would place a record at 0° N 0° E; reject
or omit the record instead.

Route queries arrive exactly as Fastify parsed them: each value is a string, an
array for a repeated key, or undefined. Use `scalarQuery`/`scalarQueries` and
reject repeated scalar keys. Never coerce an array with `String(...)` or select
one value silently.

Opaque cursors are HMAC-signed and purpose-scoped. Bind their encoded value to
the normalized query/provider context and give it a finite expiry; decoding a
cursor under another route purpose must fail.

#### Scheduled tasks

`ctx.schedule(name, options, handler)` registers work the host runs on a
schedule, for example a nightly import into the integration's schema:

```ts
ctx.schedule("refresh", { cron: "30 2 * * *", deadlineMs: 15 * 60_000 }, async ({ signal }) => {
  const rows = await ctx.http.get<Row[]>(FEED_URL, { signal, timeoutMs: 60_000 });
  signal.throwIfAborted();
  await ctx.db?.transaction(async (tx) => {
    for (const row of rows) await tx.execute("insert into items (id) values ($1)", [row.id]);
  });
});
```

- Call it from `setup()`. A call after `setup()` has returned is ignored with
  one warning; the task would otherwise attach to the next generation.
- `name` matches `^[a-z0-9][a-z0-9-]{0,63}$` and is unique within the
  integration. The handler must be a function.
- `options` holds exactly one of `cron` and `everyMs`, and `deadlineMs`:
  - `cron` has five fields (minute, hour, day of month, month, day of week) or
    is a nickname such as `@daily` or `@hourly`. It is evaluated in UTC,
    whatever the server's time zone, and must match at least once: an
    expression that never matches, such as `0 0 31 2 *`, is refused.
  - `everyMs` is between 60 000 and 2 147 483 647 milliseconds. The first run
    comes one interval after the generation goes live.
  - `deadlineMs` is between 1 000 and 21 600 000 milliseconds (six hours).
- An invalid registration throws in `setup()` and fails the load, as any
  other error there does.
- A task runs at most once at a time. A tick is skipped while the task's
  previous run has not settled, and missed ticks are not made up: a run that
  was due while the previous one was still going, while the API was down or
  while the integration was not loaded does not happen later.
- At `deadlineMs`, the run's `signal` aborts and the run is recorded as failed
  with `deadline exceeded`. The host cannot stop JavaScript that ignores the
  signal; such a handler keeps its task from running again until it settles.
  Pass `signal` to `ctx.http` calls and check it between steps.
- A handler that resolves is recorded as succeeded. One that rejects or throws,
  with any value, is recorded as failed with a description of that value (at
  most 2 000 characters); nothing reaches the process.
- A reload, of this integration or any other, aborts the `signal` of every run
  in progress. The new generation's task does not start while the old run is
  still going, until that run settles or reaches its deadline. Removing or
  disabling the integration stops its ticks.
- When the API stops, every run's `signal` aborts and the API exits without
  waiting for the handlers; a statement or transaction still running is cut
  off. PostgreSQL rolls back a transaction that had not reached its COMMIT;
  one whose COMMIT was already running may still commit although the call
  failed, and a statement already running on the server runs on until it ends
  or reaches its timeout. At the next start, runs still recorded as running
  are recorded as failed with `interrupted by restart`.
- When the outcome of a run cannot be written to the database, the host retries
  the write three times over about 20 seconds and then keeps it in memory. The
  task's next tick writes it first, and runs only once that has worked; until
  then each tick is skipped with a warning.

Every run is listed in the administration's Activity, as a job named
`<integration>: <task>` with the caption "Scheduled task"; see
[Monitoring](../administration/monitoring.md). In tests,
`createMockIntegrationContext().runScheduledTask(name)` runs a task's handler
once. The mock checks a registration as the host does, except that it checks
only the shape of a cron expression: one with a value out of range, or one that
never matches, passes the mock and fails the load in the host.

Task history in `integration_task_run` is pruned after 30 days. Scheduled tasks
do not use the admin job runner.

Scheduled tasks rely on there being one API process per instance, which is the
only supported deployment (see [Requirements](../install/requirements.md)). Each
task's running run is one row in `integration_task_run`, and the restart
recovery fails every row left running; a second API process on the same
database would start runs beside the first one's and fail them at its own
start.

#### Subject-data handlers

Apply the personal-data rules in order: use a foreign key to `public."user"`
with cascade deletion where possible; register export/erase handlers for data
that cannot cascade; export from loaded handlers and list those that could not
be asked. Keep-data uninstall is refused while erasures are pending. Requests
arriving after such an uninstall are not replayed, so retained data must cascade
or be removed. The detailed handler and catalogue contracts follow.

An integration that stores data about a person, typically in its own schema
through `ctx.db`, registers how that data is erased when the person's account
is deleted:

```ts
ctx.registerSubjectDataHandler({
  async erase(subjectId) {
    await ctx.db?.transaction((tx) =>
      tx.execute("delete from note where user_id = $1", [subjectId]),
    );
  },
  async export(subjectId) {
    return {
      notes: await ctx.db?.execute("select body from note where user_id = $1", [subjectId]),
    };
  },
});
```

- `subjectId` is the platform's account id (`"user".id`).
- Call it from `setup()`, at most once. A second call throws there and fails
  the load. A call after `setup()` has returned is ignored with one warning,
  and so is a call from work of an integration that was left out or replaced
  by a reload.
- After each generation goes live, and again in the daily run, the host lists
  every running integration with a handler in `integration_subject_handler`.
  An integration's row is deleted in two cases only: it runs (loaded and
  enabled) without a handler, which drops its pending erasures because it no
  longer erases anything, or its data is removed, which drops them because the
  data is gone. Either way the API logs how many owed erasures were dropped and
  resolves the attention item. In every other state (disabled, failed,
  incompatible, in safe mode, left out of the registry by the loader, or
  uninstalled with its data kept) the row and the pending erasures stay, so
  deletions keep being recorded for as long as its data exists.
- Deleting an account, on every path (the app, the restore replay, plain SQL),
  records one row in `subject_erasure_pending` for each listed integration, in
  the deleting transaction. The deletion never waits for a handler.
- The host then calls `erase` for each pending row, one at a time, in the
  integration's scope, with 30 seconds per call: right after a deletion through
  the API, after every activation and once a day. A call that resolves deletes
  the row. A call that rejects or throws, with any value, or runs past its 30
  seconds, keeps the row, counts the attempt and records the error (at most
  2 000 characters). Rows whose erase failed least often go first, then the
  oldest, so one person whose erase keeps overrunning does not hold up the
  others. While a call of `erase` is still unsettled after its deadline, the
  host does not call `erase` of that integration again; each run counts one
  more failed attempt on that row instead. A hung `export` does not hold up
  erasures. Rows of an integration that is not running wait until it runs.
- The administration's attention list shows "Erasure pending in _name_" while
  erasures are pending and either an erase failed (with the number of people
  waiting, the most failed attempts and the last error) or the integration
  cannot erase now (with the reason and the number of people waiting). The item
  disappears once the integration has no pending erasures left.
- `erase` runs after the account is deleted, so rows that cascade from `"user"`
  are already gone; it may also run again for the same person, for example
  after a call that outlasted its deadline finished on its own, or after a
  restore replays a deletion. It must succeed when it finds nothing. After
  `erase`, the integration must not store data about that account again, for
  example from a scheduled task or a provider request that was already under
  way. Erase everything the integration holds about the person, in its own
  schema and upstream where it copied data.
- The host cannot stop JavaScript that ignores the deadline. Keep each call well
  within 30 seconds; a person with much data is erased in the same call.
- For a person's data export, the host calls `export` of every running
  integration with a handler at the same time, in its scope, with 30 seconds
  each. Return only the given person's data, as plain JSON-serialisable values,
  at most 8 MiB once written as JSON (measured in UTF-8 bytes). What it returns
  is written to `extensions/<id>.json` in the archive, exactly as returned;
  `undefined` becomes `null`, and functions and `undefined` inside objects are
  dropped as JSON drops them. A `Map` or `Set` is written as `{}`, so convert
  them yourself. The `toJSON` methods and getters of the returned value run
  synchronously in the API process while the host writes it, in the
  integration's scope, and nothing can interrupt them there: a loop in one
  stops the whole API.
- An export that rejects or throws, runs past 30 seconds, cannot be written as
  JSON (a cycle, a BigInt, a `toJSON` that throws, a function as the whole
  value) or is larger than 8 MiB is left out. While an earlier `export` call of
  the integration is still unsettled after its deadline, the next export
  leaves it out without calling it again.
- The export also names every integration that may hold data about the
  person and was not asked: an installed integration whose manifest declares
  `subjectData.storesPersonalData` but that registered no handler
  (`extension-no-export-handler`); one that cannot run and is listed with a
  handler, declares personal data or has its `ext_<id>` schema
  (`extension-not-loaded`); and one the registry does not hold although it is
  listed or its schema exists, for example after an uninstall that kept its
  data (`extension-not-installed`). The export is still delivered: its
  manifest and processing information list every extension with
  `outcome: "included"` or `"unavailable"` and the `warningCode`, its README
  names the extensions it asked and the file of each, and names each one left
  out under "Extensions that could not be asked" with the reason and that the
  operator has been asked to provide the data. Each one left out opens an
  operator task `extension:<id>` on the case, with the code as its public code,
  and is logged with the case id; the case cannot be completed until the
  administrator resolves it. The tasks are opened under the case's lock with
  a new version and an `export_incomplete` event; a case completed while the
  export was collecting is reopened, and on a refused case the export is
  refused.
- An installed integration may describe its data for the processing
  information in `subjectData.registrations` (at most 64). Each entry is a
  catalogue registration without `source` and `collectorId`; the host sets
  `source` to `"extension"` and, for a `collector` entry, `collectorId` to
  `"extension:<id>"`, so the entry shows the outcome of the integration's
  export. An `operator_task` entry has no collector and is shown as checked by
  the operator. An entry may add a `title` (at most 200 characters) and
  `description` (at most 2 000), which the report shows as its category and
  purpose. An entry that fails the catalogue's schema, takes an id that is
  already in the catalogue, declares `not_personal` or sets `source` or
  `collectorId` is left out with one warning naming the integration and the
  entry's index.

In tests, `createMockIntegrationContext()` keeps the registered handler in
`registered.subjectDataHandler`, and `eraseSubject(id)` and `exportSubject(id)`
call it.

### Registering capabilities

The context exposes one typed registrar per provider contract. Each pushes the
provider onto the integration's per-domain provider list, where the matching
orchestrator picks it up at request time:

```ts
interface IntegrationContext {
  registerTransitProvider(p: TransitProvider): void; // → "transit"
  registerRealtimeProvider(p: RealtimeProvider): void; // → "live-transit"
  registerMobilityDataSource(p: MobilityDataSourceProvider): void; // → "data-source"
  registerWeatherProvider(p: WeatherProvider): void; // → "weather"
  registerAirQualityProvider(p: AirQualityProvider): void; // → "air-quality"
  registerGeocodingProvider(p: GeocodingProvider): void; // → "geocoding"
  registerRoutingProvider(p: RoutingProvider): void; // → "routing"
  registerRideProvider(p: RideProvider): void; // → "ride-hailing"
  registerPhotoProvider(p: PhotoProvider): void; // → "photos"
  registerStreetLevelProvider(p: StreetLevelProvider): void; // → "street-level-imagery"
  registerReviewProvider(p: ReviewProvider): void; // → "reviews"
  registerPoiSearchProvider(p: PoiSearchProvider): void; // → "poi-search"
  registerSearchSuggestionProvider(p: SearchSuggestionProvider): void; // → "search-suggestions"
  registerKnowledgeProvider(p: KnowledgeProvider): void; // → "knowledge"
  registerGtfsCatalogProvider(p: GtfsCatalogProvider): void; // → "gtfs-catalog"
  registerRoadConditionsProvider(p: RoadConditionsProvider): void; // → "road-conditions"
  registerFuelStationProvider(p: FuelStationProvider): void; // → "fuel-stations"
  registerParkingSiteProvider(p: ParkingSiteProvider): void; // → "parking-sites"
  registerChargingSiteProvider(p: ChargingSiteProvider): void; // → "charging-sites"
  registerCameraProvider(p: CameraProvider): void; // → "cameras"
  registerMessageSignProvider(p: MessageSignProvider): void; // → "message-signs"
  registerLandmarkModelProvider(p: LandmarkModelProvider): void; // → "landmark-models"
  registerRoadWeatherProvider(p: RoadWeatherProvider): void; // → "road-weather"
  registerServiceVehicleProvider(p: ServiceVehicleProvider): void; // → "service-vehicles"
  registerBorderCrossingProvider(p: BorderCrossingProvider): void; // → "border-crossings"
  registerHazardsProvider(p: HazardsProvider): void; // → "hazards"

  registerRoute(method, path, handler, options?): void; // options.rateLimitTier, requireAuth, bodyLimit
  registerHealthCheck(fn: CustomHealthCheckFn): void; // overrides manifest probe
  setDataSources(list: IntegrationDataSource[]): IntegrationDataSource[]; // runtimeDataSources only; returns the accepted list
}

interface HostIntegrationContext extends IntegrationContext {
  registerDisclosure(d: Disclosure): void; // AI-search or e-mail processing note on the privacy page
}
```

The registrars check the registered shape at runtime as well as through types, so the
orchestrator can dispatch on a declared capability rather than reflecting over
the object. `registerRoute` mounts a route under the integration's prefix; passing
`{ requireAuth: true }` makes the host reject unauthenticated callers with 401
before the handler runs, and before the request body is read. A route accepts a
body of up to 1 MiB; declare `bodyLimit` (in bytes, at most 8 MiB) in the options
of a route that needs more. Every matched route consumes exactly one operation-tier
bucket: `rateLimitTier` defaults to `public`, upstream-heavy point/list routes use
`expensive`, turn-by-turn directions use `routing`, routes a client calls on
every debounced keystroke (autocomplete, forward geocoding) use `typeahead`,
and tile fan-out uses `tile`. `contribution` (30 a minute) and `enrollment`
(10 a minute) are for crowd contributions and reporter-key enrollment that the
API relays under its own credential, where the upstream no longer limits each
client address. A request
under `/api/integrations/` that matches no enabled integration route is charged
to the host's unmatched-route bucket before its 404. In addition, `POST`, `PUT`, `PATCH`, and
`DELETE` requests consume a separate per-client integration-ingress bucket before
Fastify parses their bodies. `GET` and `HEAD` do not use that admission bucket, so
bursty integration tile traffic retains its dedicated tier. Do not add integration
paths to the global URL-pattern limiter.

#### Tile proxies

A route that relays map tiles from an upstream uses `createTileProxyHandler`
from the server-only `@openmapx/integration-framework/tile-proxy` entry instead
of its own `fetch`:

```ts
ctx.registerRoute(
  "GET",
  "/tiles/:z/:x/:y.png",
  createTileProxyHandler(ctx, {
    kind: "raster",
    label: "Waymarked Trails tile",
    url: ({ z, x, y }) => `https://tile.example.org/${z}/${x}/${y}.png`,
    maxZoom: 18,
    fallbackContentType: "image/png",
    cacheControl: "public, max-age=604800, s-maxage=604800",
  }),
  { rateLimitTier: "tile" },
);
```

The handler accepts only decimal `z`, `x` and `y` path parameters inside the Web
Mercator grid up to `maxZoom` (default 22) and answers 400 before any upstream
request otherwise, so a path parameter can never reach the upstream URL
unchecked. `url` receives the parsed tile and the request and may return `null`
to answer 400 for other invalid parameters. `kind` selects the raster or vector
media-type allowlist and byte ceiling. The tile streams through
`ctx.http.getStream`; with `cache` it is buffered into `ctx.cache.withCache`
instead. Upstream 404 answers 404, `empty` maps "no data"
statuses to 204, and every other failure answers 502 with `{ error }`. Logs name
the label and status but never the URL, because keys often sit in the query.
Keep the path literal in `registerRoute` so OpenAPI extraction sees it, and wrap
the handler in your own when a gate must answer first.
`createUpstreamImageHandler` applies the same rules to a fixed-path image such as
a legend. `parseWebMercatorTileCoordinates` and `tileBoundsWebMercator` (WMS
`bbox` values) are exported for routes that need them directly.

Provider health accepts only closed outcomes. Timeouts, connection failures,
upstream 5xx responses, other upstream 4xx responses, authentication failures,
and invalid payloads affect the circuit; valid empty results, policy rejection,
quota denial, and bad caller input remain observable without penalizing the
provider. Bad caller input (code `invalid_request`, thrown as
`ProviderInputError`) is a value the adapter rejected itself, or an upstream 404
or "unknown stop/station/line" answer to a lookup keyed by an identifier the
caller supplied, so repeated bogus identifiers cannot open a circuit. The
adapter maps it where it knows the identifier came from the caller; a 404 on a
fixed endpoint stays a counted failure. An orchestrator that
looks up identifiers it took from provider results, not from the request,
counts such an answer as a provider failure. A cancellation is recorded in metrics
only and records no outcome: it does not change counts, the last error or the
latency average, and the host ignores a `caller_cancelled` record. If the
cancelled call was the half-open probe, the orchestrator gives the lease back
with `releaseProbe(providerId, heldProbe(providerId))`, read when the call
started, so the next request can probe at once; the release deletes the lease
only while it still holds that owner token.

For a deliberate provider decline, throw `ProviderDeclinedError` with `no-coverage` when the request lies outside coverage, `no-data` when the place is covered but the source publishes no data of that kind, or `unsupported` for an unsupported mode or option. The chain moves on and classifies these as the observable, non-counted `input` outcome. Reserve `unavailable` for a missing required service; it is a counted connection failure. Backend extension authors import the error from `@openmapx/integration-sdk/errors`.

Weather forecasts also decline with `no-data` when a response has the expected shape but no row carries the required values; a response with the wrong shape remains a payload error.

Orchestrators derive the outcome with `classifyProviderFailure(error, signal)`
from `@openmapx/integration-framework`, passing the caller's signal. The error
that settled the call decides: a caller abort is `caller_cancelled`, a deadline
is `timeout` even though it aborts a signal, and an upstream failure that
settled before the caller aborted keeps its own outcome. Abort a
generation-owned signal with `ProviderRetiredError` on shutdown or reload, so a
call the host interrupts is also a cancellation rather than a provider failure.
Wrap the provider promise in `raceCallerAbort(work, signal)` (or run it through
`runWithProviderDeadline`) so a provider that ignores its signal still settles
as cancelled when the caller leaves. Keep bounded operator detail separate from the outcome code. Air-quality metrics likewise
accept only closed method, outcome, cache, evidence-class, rejection, quota, and
compatibility fields; user strings and location identifiers are not labels.

### Lifecycle, events, and discovery

```ts
interface IntegrationContext {
  onActivate(activate: () => void, rollback?: () => void): void;
  onShutdown(cleanup: () => Promise<void>): void;
  getRequiredService(key: string): { serviceId: string; url: string; enabled: boolean } | null;
  resolvePlatformEndpoint(id: PlatformEndpointId): ResolvedPlatformEndpoint | null;
  getDisallowedSourceIds?(): Promise<ReadonlySet<string>>; // installed code: its own sources only
}

interface HostIntegrationContext extends IntegrationContext {
  emit(event: string, data: unknown): void;
  on(event: string, handler: (data: unknown) => void): () => void;
  getIntegrationsByDomain(domain: string): LoadedIntegration[];
  getProviderOrder(domain: string): readonly string[];
  getProviderOrderFingerprint(domain: string): string;
  getDisallowedSourceIds?(): Promise<Set<string>>; // every integration's sources
  getDisallowedIntegrationIds?(): Promise<Set<string>>;
}
```

`emit`/`on` are a lightweight event bus shared across built-in integrations.
`onActivate` publishes a synchronous process-wide mutation when the generation
activates. During reload, the host defers it until staging succeeds; a rollback
callback restores the old state if activation fails. Use it for shared setters
or registries that staging must not change early. Keep ordinary provider state
local to `setup` where possible.

`onShutdown` registers cleanup run when a generation retires or is discarded.
Register cleanup as resources are created. Abort pending requests, cancel timers
and unsubscribe listeners; prevent retired requests from publishing into new
state. When a reload retires an installed integration or it is left out, the
host waits at most 10 seconds for each of its handlers, logs a warning naming
the integration, and goes on without it. When the API process stops, the
installed integrations run their handlers side by side, each its own in
order, and all of them share 5 seconds in total; the host then logs the
integrations still running and shuts down without them.
`getIntegrationsByDomain` lets an orchestrator enumerate its peers.
`getProviderOrder(domain)` returns the operator's order for a domain: the
integration ids in the `providerOrder` setting of the domain's orchestrator
integration (`ORCHESTRATOR_BY_DOMAIN`), read even while that integration is
disabled. `collectOrderedProviders(ctx, domain)` applies it: providers of listed
integrations first, in list order, then all the others in the domain's fallback
order: provider `priority` ascending for routing, weather and live transit, the
air-quality orchestrator's own policy, street-level imagery last for photos,
registry order elsewhere. Transit keeps its roles ahead of the list: baseline,
regional, fallback, then enrichment providers, each role in the operator's
order, then by `priority` and id; its planning, prefix and lookup resolution,
stop search without a bounding box and the provider-priority lookup used to
deduplicate stops all use that one order. Stop deduplication still ranks by
`priority` first, so that order only breaks ties between equal priorities.
It appends the
others by default; a caller passes `unlisted: UNLISTED_BY_DOMAIN[domain]` (or
`"exclude"`) to drop them, as geocoding's list is a selection. A listed
integration that is not loaded is skipped. An order keeps each id once and at
most 64 entries, whether it comes from stored configuration or from the
`INTEGRATION_<ID>_PROVIDER_ORDER` override, which takes precedence; a longer one
is cut with a warning. Operators read the served order at
`GET /api/admin/provider-order` and change it through the orchestrator's
configuration. `getProviderOrderFingerprint(domain)` follows the same served
order, including the fallback part, so it changes whenever the order in which
the domain's providers are served changes; include it in cache keys whose
answers depend on which providers served them.
`getRequiredService(key)` is how an integration reads a resolved requirement at
runtime (see below). `resolvePlatformEndpoint(id)` returns the instance of a
platform backend the integration should query, as its health checks probe it
(see [Platform endpoints](#platform-endpoints)). The two `getDisallowed*` resolvers expose the operator's
data-use policy: orchestrators skip providers whose source or whole
integration the policy disallows, and fall back to the next. An installed
integration's `getDisallowedSourceIds` lists only its own declared source IDs
(and its id), so it can gate its own routes and acquisition without learning
another integration's state.

## Domains and provider contracts

For the data-rich domains, the framework defines TypeScript provider contracts
in
`packages/integration-framework/src/contracts/`. A provider implements the
interface; the domain orchestrator consumes the typed shape. The contracts in
the mobility domains return their data wrapped in a `MobilityResult<T>`, so
attribution and freshness flow through every call unmodified.

| Domain                 | Contract                     | What providers in it do                                                                                                                             |
| ---------------------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `geocoding`            | `GeocodingProvider`          | Forward geocode, autocomplete, reverse geocode.                                                                                                     |
| `ride-hailing`         | `RideProvider`               | Availability, fares and booking handoffs; driving geometry comes from routing.                                                                      |
| `air-quality`          | `AirQualityProvider`         | Current, forecast, station and raster evidence; see [Air-quality integrations](./air-quality-integrations.md).                                      |
| `search-suggestions`   | `SearchSuggestionProvider`   | Unified autocomplete contributions.                                                                                                                 |
| `street-level-imagery` | `StreetLevelProvider`        | Image search, links, coverage and nearby street-level imagery.                                                                                      |
| `routing`              | `RoutingProvider`            | Turn-by-turn directions, plus optional isochrones (`getIsochrone`), map-matching and traffic proofs (`supportsTrafficProof`).                       |
| `transit`              | `TransitProvider`            | Stops, departures/arrivals, routes, trip planning, vehicle positions, alerts.                                                                       |
| `live-transit`         | `RealtimeProvider`           | Realtime overlays: vehicle positions, service alerts, trip-update deltas.                                                                           |
| `data-source`          | `MobilityDataSourceProvider` | Map data sources: bike/car/scooter sharing, and the user-facing merger over the charging-sites, parking-sites, fuel-stations and cameras providers. |
| `weather`              | `WeatherProvider`            | Current conditions, hourly and daily forecasts.                                                                                                     |
| `photos`               | `PhotoProvider`              | Place imagery, including fast OSM-tag-based hero lookups.                                                                                           |
| `reviews`              | `ReviewProvider`             | Fetch, aggregate, and submit place reviews.                                                                                                         |
| `poi-search`           | `PoiSearchProvider`          | Category and free-text POI search within a bounding box.                                                                                            |
| `knowledge`            | `KnowledgeProvider`          | Place enrichment from reference sources.                                                                                                            |
| `gtfs-catalog`         | `GtfsCatalogProvider`        | List GTFS feeds for the schedule-feed importer to ingest.                                                                                           |
| `road-conditions`      | `RoadConditionsProvider`     | Live road/traffic conditions: incidents, roadworks, closures, and per-segment congestion speeds.                                                    |
| `charging-sites`       | `ChargingSiteProvider`       | EV charging sites with charge-point status and tariffs, merged by the `ev-charging` data source.                                                    |
| `parking-sites`        | `ParkingSiteProvider`        | Parking facilities with live occupancy, merged by the `parking` data source.                                                                        |
| `fuel-stations`        | `FuelStationProvider`        | Fuel stations with per-grade prices, merged by the `fuel` data source.                                                                              |
| `cameras`              | `CameraProvider`             | Traffic and scenic cameras with their views, current stills and streams, merged by the `webcam` data source.                                        |
| `message-signs`        | `MessageSignProvider`        | Dynamic message signs and the pages each shows, merged by the `message-signs` data source.                                                          |
| `landmark-models`      | `LandmarkModelProvider`      | Catalogues of georeferenced 3D landmark models, merged and drawn in the 3D view by the `landmark-models` orchestrator.                              |
| `road-weather`         | `RoadWeatherProvider`        | Road weather stations with the surface and air values they measure, merged by the `road-weather` data source.                                       |
| `service-vehicles`     | `ServiceVehicleProvider`     | Where road service vehicles are and the work they report, merged by the `road-maintenance` data source.                                             |
| `border-crossings`     | `BorderCrossingProvider`     | Land border crossings with each queue's wait in each direction, merged by the `border-crossings` data source.                                       |
| `hazards`              | `HazardsProvider`            | Weather alerts, natural hazards, fire detections and their density grid, read by the four hazard overlays through `createHazardsOrchestrator`.      |

The contracts share these conventions:

- **Capability self-description.** `TransitProvider` and `RealtimeProvider` carry
  a `capabilities` object declaring which optional methods they actually
  implement, plus `coverage` (a bounding box or `{ all: true }`) and a numeric
  `priority` (lower wins). The orchestrator reads these to route a request to the
  right provider instead of probing methods at runtime.
- **Optional methods.** Most contract methods are optional; a provider implements
  only what it supports, and the capability object (or simple presence) tells the
  orchestrator what is available.
- **Attribution on the provider.** Mobility contracts expose `attribution`
  directly, and transit additionally offers `getFeedAttribution()` for
  integrations that front many feeds, each with its own license.

Domains without a typed contract, such as `map-overlay`, still appear in
`domains`. They describe UI surfaces rather than a registered provider object.

### 3D landmark models

A `landmark-models` provider keeps a catalogue of georeferenced glTF models in
memory and returns it from `snapshot()`. Each `LandmarkAsset` carries the model
files by sha256, the OpenStreetMap elements it replaces, an optional ground
footprint, a review tier and receipts captured when the catalogue loaded. Two
fields decide how the browser treats it:

- `grounding`: `anchor` places the model at the anchor's terrain height;
  `footprint-minimum` uses the lowest terrain under its footprint.
- `derivedFootprintAllowed`: whether the browser may outline the model's own
  base to hide extruded buildings when the provider has no footprint.

`fetchModelGzip(sha256, signal)` returns the verified gzip file of a listed
model, `unlisted` for an unknown sha256 and `gone` when the upstream no longer
has a listed file. `@openmapx/open-landmarks-client` implements all of this for
upstreams that publish the Open Landmarks v1 static API, so a provider for such
an upstream is a manifest and a normalizer.

The `landmark-models` orchestrator merges the providers. Overlap exists only
between providers: the best review tier wins, then the provider id. It serves:

| Route                                                                | Response                                                                                                       |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `GET /api/integrations/landmark-models/coverage`                     | The occupied z12 cells, each provider's release and the ODbL notice for the republished placements.            |
| `GET /api/integrations/landmark-models/cells/:x/:y`                  | The merged assets of one z12 cell; pass the coverage `revision` as `r` to make the answer cacheable for a day. |
| `GET /api/integrations/landmark-models/models/:provider/:sha256.glb` | A model of a shown asset, verified and immutable. Browsers never contact a provider's host.                    |

### Map details

The built-in `map-details` integration fills the 3D view close up: forests
planted from the base map's land cover, street objects, and real-width street
paint. It is web-only and draws in two layers: one `fill` layer of street
paint, served through a custom protocol whose tiles a module Web Worker derives
from the tile server's `street_detail` tileset, and one three.js custom layer
of instanced procedural models lit by the shared scene light. Map
configuration advertises `streetDetailTilesUrl` only while the tile server
serves that tileset. The worker fetches and caches tiles itself and derives
everything in pure TypeScript under `integrations/map-details/web/derive/`.

Continue with [Data-source integrations](./data-source-integrations.md),
[Transit integrations](./transit-integrations.md) or
[Ride integrations](./ride-integrations.md) for the domain-specific rules.

## Map overlays

Both built-in and installed integrations can use `mapLayer`, `sharedMapLayer`,
`legend`, `layerSelector`, `overlay`, `searchCategory`, `panel` and `mapControl`.
Installed slots use the web SDK and a bundled default export. Prefix MapLibre
sources, layers and images with `useMapIds()` (`ext:<id>:`), and register the
attribution for rendered records through SDK hooks. All these ids share the
map's namespace.

Strings load under `integrations.<id>` for built-ins too; `labelKey` resolves
there first. `useIntegrationStorage` uses `openmapx:ext:<id>:` and
`integrationDatabaseName(id)` names the integration's IndexedDB database. Both
are cleared on account deletion in that browser. Register a map click mode with
`registerMapClickMode` inside an effect that returns its remover, releasing it
on disable, crash or unmount. Each slot instance has its own error boundary;
a crash removes that slot for the session and logs to the console.

An in-tree integration that draws on the map (`domains` includes
`map-overlay`) ships a `map-layer.tsx`. Its
legend is the one part it can declare instead of writing.

`map-overlay` is the internal rendering classification for such integrations; it
does not by itself create a user control. A **user-selectable overlay** also
declares `frontend.layerSelector` and `frontend.overlay`, which register overlay
state and its `ov=` URL token. An integration that declares only
`frontend.mapLayer` is **ambient map content**: the host mounts it while it is
enabled, it owns its own lifecycle and credits, and it has no selector, legend,
overlay store or URL state. `overlay-ambient-places` is the built-in example.

### Declarative legends (no shipped legend code)

`frontend.overlay.legend` describes the legend in the manifest and a generic host
renderer draws it, so an overlay needs no `legend.tsx`. Declare a `kind` of
`categorical` (discrete `items`, each a color plus a `label` or `labelKey`) or
`ramp` (a value→color gradient given as `stops`), with an optional `title` or
`titleKey`. The host escapes every value it renders.

`frontend.overlay` also carries `excludes` (sibling overlays that switch off when
this one switches on) and `minZoom`.

### How the map shows legends

The map shows the legends of all open overlays in one card at its bottom edge,
one legend at a time behind a tab named by the overlay's
`layerSelector.labelKey`. The overlay switched on last is shown first. Code
legends render through the shared `OverlayLegend` shell: inside the card the
host owns the surface and width, so a legend's `paperSx` applies only where it
is rendered on its own, and a title that only repeats its tab is left out. The
measurement and travel-time tools are toolbars with their own close button, not
legends, and stand above the card.

### Map layers (shipped components)

For built-ins the layer is a shipped component (an installed integration ships the
same slot in `dist/web/index.mjs`): `map-layer.tsx`, with the
`frontend.mapLayer` flag set (and `frontend.legend` plus a `legend.tsx` when the
declarative legend above isn't expressive enough). Built-in overlays use the
web host's focused integration API instead of importing arbitrary application
modules:

```tsx
import { useMemo } from "react";
import { EMPTY_FEATURE_COLLECTION } from "@/integration-api/map/mapLayerGroup";
import { useMapLayerGroup } from "@/integration-api/map/useMapLayerGroup";

export default function MapLayer() {
  const visible = useMyOverlayStore((s) => s.layerVisible);
  useMapLayerGroup(
    useMemo(
      () =>
        visible
          ? {
              sources: { "my-source": { type: "geojson", data: EMPTY_FEATURE_COLLECTION } },
              layers: [
                { id: "my-circles", type: "circle", source: "my-source", slot: "overlay-points" },
              ],
            }
          : null,
      [visible],
    ),
  );
  return null;
}
```

A style change (theme, basemap or satellite switch) destroys every source and
layer an overlay added, so installation is a reconciliation, not a one-off
call. Choose the narrowest lifecycle primitive:

- `useMapLayerGroup` from `@/integration-api/map/useMapLayerGroup` declares the
  sources and slotted layers as data. It reconciles on every render, rebuilds
  inside the style change, applies a changed layer spec, and tears everything
  down when the descriptor is `null`. Put GeoJSON data in the descriptor, or
  declare `EMPTY_FEATURE_COLLECTION` and publish features through
  `useGeoJsonSourceDataBridge`, which replays the latest payload onto a
  recreated source. Its stable identity keeps a re-memoized descriptor from
  resetting published data.
- `useStyleSyncedLayer` covers one source and one layer whose source cannot be
  declared as data, such as an attributed raster acquired through
  `addAttributedRasterSource`.
- `subscribeStyleLoaded` from `@/integration-api/map/styleLoadedSync` runs an
  imperative reconciliation now and after every style mutation. Use it for
  placement relative to basemap layers, custom layers or per-frame updates.
  The callback runs often and must be cheap and idempotent: adding a source,
  layer or image emits another `styledata`. Return its unsubscribe from the
  effect, and remove what it added with `removeSlottedLayers`.
- `mapTerrainProbe` from `@/integration-api/map/terrainProbe` reads 3D terrain
  heights for custom layers: a sample counts only once its DEM data is loaded
  and the drawn tile has its own height. The probe types, `sampleTerrainGrid`
  and `bilinear`, and the custom-layer frame maths (`mercatorOrigin`,
  `cameraMatrix`, `objectMatrix`, `instanceMatrix`) come from `@openmapx/core`;
  the landmark models and the map details share them.
- `useOfflinePackageActive` from `@/integration-api/map/offlinePackage` tells
  whether an offline package supplies the base map, for layers that add
  runtime tile sources only online.
- `useSceneLight` from `@/integration-api/map/sceneLight` reads the shared
  scene light: the sun's direction, colours and intensities for 3D content,
  whether it is night, and the globe's sky colours. Custom 3D layers light
  their models from it (`sunVector` gives the direction), so they match the
  extruded buildings. Only the host sets MapLibre's light; integrations never
  call `map.setLight`.

Installation needs a parsed stylesheet, not loaded tiles. Do not gate it, or
asynchronous image completion, on `isStyleLoaded()` or an idle event: an
unrelated pending source or continuous animation would leave the overlay
missing. Fence asynchronous completions by the current effect, map and source
identity.

The four primitives in order of preference: `useMapLayerGroup` whenever the
sources can be written as data, which covers GeoJSON and vector tile sources,
brand or icon images through the descriptor's `images` loaders, and paint that
follows selection or focus; `useStyleSyncedLayer` for a single attributed raster;
`subscribeStyleLoaded` only when the layer must sit relative to a basemap layer,
is a custom layer, or changes every frame; plain imperative code only for the
basemap, terrain and globe, and for standalone maps without a `MapContext`.

A physical map click has one owner. Every map click handler, layer-scoped or
not, starts with `getMapClickOwner(event)` from
`@/integration-api/map/mapClickOwnership` and leaves an owned click alone; an
active picker or tool takes its point with `claimMapClick(event, owner)`.

Overlays answer clicks and hover with `useMapOverlayInteraction` from
`@/integration-api/map/useMapOverlayInteraction`:

```tsx
useMapOverlayInteraction({
  id: "my-overlay",
  layerIds: [CIRCLE_LAYER_ID],
  priority: 50,
  enabled: layerVisible,
  onClick: ({ event, features }) => popup.show(buildPopup(features[0], event.lngLat)),
  onHover: (features) => setHovered(features?.[0]?.id ?? null),
});
```

All registrations on a map share one click listener and one pointer listener.
Where layers of several overlays overlap, the registration with the highest
`priority` that has a rendered feature under the pointer gets the click, the
hover and the pointer cursor; between equal priorities, the registration made
first wins. `onHover` runs on every pointer move, with the features when its
overlay owns the hover and with `null` otherwise. The arbiter checks click
ownership, adds the layers to the interactive registry that the plain-map click
handler skips, and looks layers up at event time, so a registration survives
style changes and may start before its layers exist. Without `onClick` an
overlay only shows the pointer cursor, for features that another handler opens,
and its layers stay out of the registry. `useMapOverlayPopup(open)` from the
same module opens an overlay's popup in place of any other overlay's popup and
closes it when `open` turns false or the overlay unmounts.

Priorities in use: area and line overlays 10 to 20, point overlays 50, moving
live-transit vehicles 60, and road-condition incidents and markers 100 to 110.
Results the user asked for take 200 to 203: data-source results 200, category
results 201, the stops a transit category draws in place of its pins 202, and
route search results 203. The open saved list takes 210. Give a new
overlay a priority of its own rather than relying on registration order. A
static test rejects pointer listeners and cursor writes in integrations and
shared integration components outside this pipeline; the measurement and
travel-time tools, which own the map while active, are its only exceptions.

MapLibre mounts DOM markers inside the map's event container, so a click on a
marker is also a map click at that point. Unclaimed, the plain-map handler drops
a pin there and layer handlers open whatever lies beneath. Bind each marker
element with `bindMapMarkerActivation(element, { onActivate })` from
`@/integration-api/map/mapMarkerActivation`. It claims the click for the marker
and runs the action, leaves a click an active picker owns to the picker, and
handles Enter and Space. The click is claimed, not stopped, so listeners outside
the map such as click-away dismissal still see it. Omit `onActivate` for a
marker that has no action but still covers the map. A static test rejects map
click handlers that skip the ownership check and marker code that bypasses the
binding.

The modules under `apps/web/src/integration-api/` are an app-local API for
trusted integrations compiled into the OpenMapX web build. They group map,
overlay, runtime, and reusable component capabilities behind focused import
paths. They are not a package, a remotely consumable extension SDK, or a
same-origin script interface. Production frontend sources under `integrations/`
may import only these web-host paths; a boundary test rejects private web
imports, path escapes, broad barrels, and dynamic host entry points.

### Crediting an overlay's sources

The map layer owns the credits for content actually rendered; a legend's
visibility never controls that ownership. Trusted built-ins import the focused
host APIs:

```tsx
import { useRenderedMapAttributions } from "@/integration-api/overlay/useRenderedMapAttributions";
import { useRasterMapAttributions } from "@/integration-api/overlay/useRasterMapAttributions";
import { useMarkerMapAttributions } from "@/integration-api/overlay/useMarkerMapAttributions";
```

`withFeatureContributors(feature, captured)` writes the immutable receipt as JSON
in `properties._mapAttributions` for GeoJSON/MVT. Register the actual layer IDs
with `useRenderedMapAttributions(key, layerIds, visible, options?)`. The shared
per-map scheduler refreshes after viewport/filter/zoom/source and placement
changes on a shared 250 ms interval. Ordinary overlays use one union viewport
query per scheduled pass. Native basemap receipts are published separately on
installation/style events and never add viewport queries.
It preserves visible old receipts during refresh/worker lag and does not wait for
unrelated sources to become idle. Each hook instance owns its registration, even if readable keys
are reused.

`options.layerContributors` is a captured per-layer lookup only for proven
uniform supplier layers. A bounded `resolveFeatureContributors(feature)` can
project captured field ownership for the feature's rendered band. `undefined`
falls through to the exact serialized feature receipt, then uniform-layer
receipt; explicit `[]` stops fallback. Never resolve heterogeneous records from
a whole query response. For example, FLOW casing owns geometry, while a color
band owns only the fields used for its color/opacity; popup fields are projected
separately.

Visibility follows evaluated paint and actual rendered channels: stroke-only
circles, visible labels without icons, and overlapping heatmap kernels can
contribute. Independently placed icon/text channels require separate query
layers. Layer min/max zoom governs disappearance; a source's maximum zoom still
permits overzoom. Partial alpha gradients require split queryable geometry or a
trusted `complementaryGradientGroups` certificate with the same geometry and
receipt and complete alpha coverage. Threshold heatmap palettes need a host
adapter that proves the painted pixels.

The tracker groups queried hits by layer and memoizes validated presentations by
complete captured content, including notices, timestamps and placement policies.
It still observes render/idle changes for late symbol placement and transitions.
For a trusted built-in `resolveFeatureContributors` callback,
`options.featureContributorKey(feature)` can identify identical projection inputs
within one layer and refresh. Include every input that can change the returned
receipts, including explicit absence; never key only by provider/source ID. Omit
this optimization when equivalence cannot be proven. Keys and resolver results
are not reused across owners, layers, refreshes or option updates, and every hit
still passes its evaluated paint visibility checks before grouping. Remote
records or community payloads cannot supply these callbacks.

A popup that names the sources of the record it shows renders them with
`buildPopupCreditsHtml(receipts, options)` from
`@/integration-api/map/popupCredits`, never with hand-built credit text. It
behaves like a panel's credit strip: notices a licence requires beside the
content stay visible with their links and branding; every other source reads
"Source · Licence", linked to the source or to its entry on the licenses page;
and the complete credits, including any change notice, sit one action away in
a disclosure. Read the viewer's wording with `usePopupCreditOptions()` from
`@/integration-api/runtime/usePopupCreditOptions`, keep it in a ref for
imperative map handlers, and pass the same captured receipts the layer credits
on the map.

Dense traffic-flow tiles deliberately use **conservative tile coverage**, rather
than per-road viewport hit testing. The trusted host factory
`createVectorTileCoverageContributorResolver` in
`@/integration-api/overlay/vectorTileCoverageContributors` reads captured field
receipts from currently renderable, nonempty uploaded vector-tile buckets. Pass
its result through `options.resolveTileCoverageContributors` and leave those
layers out of the exact query layer list. This includes suppliers from offscreen
portions of edge tiles (and potentially filtered/occluded features); it is an
explicit overcredit tradeoff, never evidence of an exact viewport hit. Incidents
and ordinary overlays keep exact rendered attribution. Do not opt other layers
into this scope without deciding that extra tile suppliers are acceptable.

Create the resolver once with immutable options. Its equivalence key must cover
all field-projection inputs for every configured layer, including full captured
receipts and explicit absence. It scans properties once per raw payload/encoding,
then reuses immutable projected snapshots through style reparsing, overzoom and
refresh failures that retain drawable data. Errored/unloaded tiles that the
renderer stops drawing contribute nothing. Successful replacement, source replacement, tile eviction,
layer visibility/zoom and evaluated constant zero paint update the current union.
No source catalog, provider manifest or successful-request history substitutes
for retained tile receipts. The host owns the version-pinned MapLibre bridge;
community payloads cannot configure executable resolvers. FLOW popup credits
remain projected separately from the clicked feature's actual displayed fields.

DOM markers use `useMarkerMapAttributions(key, element, captured)`, which checks
painted marker visibility in the map container. Custom GPU/DOM drawing may use
`options.resolveCustomContributors`, a **trusted host callback** proving the
currently painted content and returning its captured receipts. It must not be
a toggle, allocation counter, or response-wide union. Neither callbacks nor
gradient certificates may come from community payloads.

For raster content, use `useRasterMapAttributions(key, descriptors, visible)`.
Each descriptor contains `{ layerId, sourceId, contributors }` for the actual
mounted supplier, captured before its acquisition. Add the source with the
focused `addAttributedRasterSource` helper **before adding its layer**, and call
`updateRasterAcquisitionContributors` before changing tiles/URLs for future
acquisitions. Both live in
`@/integration-api/overlay/rasterMapContribution`. Opacity-zero preload frames,
missing-key suppliers and failed first loads owe no active-frame credit;
retained successful tiles and fading parents keep their original receipt during
partial failures. A tile of a uniformly credited source that was acquired
before any credit was known (the integration registry had not loaded yet) holds
an empty receipt and takes the source's current credit once the hook supplies
it, so a layer that was already showing needs no source or layer rebuild when
the registry arrives. Add sources from an effect that reads the resolver through
a ref, so the effect does not rerun and rebuild them when the registry changes.
The hook combines only content actually sampled by the raster renderer,
including old and new suppliers during a fade.

The host adapter wraps MapLibre's public `RasterTileSource.loadTile` acquisition
entry point and observes the texture/loaded commit for each invocation. It also
uses MapLibre 6.13's retained tile coordinates and evaluated raster paint to
prove visible content. This engine coupling belongs in the host adapter, not in
a provider. A MapLibre upgrade needs real-engine tests for initial load/failure,
concurrent completion order and texture reuse, silent expiry/reload, partial
failure, eviction/pan, fading parents, overzoom and style reload. A source
settled event or a successful request in the past cannot prove present pixels.

Native basemap receipts bind to the installed style/layer/source generation;
pending or failed style acquisition keeps the retained generation's receipts.
Source-object identity preserves the original supplier when a style diff retains
cached content. Style-only backgrounds never establish a data supplier. The host
conservatively credits the union of installed native receipts, including hidden,
out-of-zoom, offscreen or raster-covered layers. It updates on installation and
style events, without native feature queries, repaint requests, evaluated-paint
exposure analysis, raster coverage clipping, mesh readback or tile-domain queries.
Basemap crediting therefore does not depend on projection, terrain, placement,
alpha or the current viewport. Overlay and incident record-level contribution
filtering remains independent and uses the rendered-content APIs above.

A MapLibre upgrade must still verify installed style/layer/source identity and
style-load event ordering, including retained content during pending or failed
style changes. Raster overlays retain their separate texture/fade adapter and
its real-engine validation requirements described above.

`useMapAttributions` remains a lower-level owner for already projected visible
popup/custom credits, not a geometry visibility detector. Capture exact suppliers
before acquisition and project the displayed record/field receipts; do not
register credits from toggles, whole manifests/domains or live registry lookups.
A static wiring guard checks actual focused host calls/imports and excludes
test-only mentions; behavioral provider/rendering tests prove the supplied
receipts and visible projection.

### Installed UI code

A community integration artifact can ship a prebuilt `dist/web/index.mjs`, which
its manifest declares as `frontend.entry`, and `messages/<locale>.json`. The
installer refuses a bundle the manifest does not declare (or the reverse), a
code slot without the bundle, any other file below `dist/web/` (the browser code
is one bundled file) and the retired `dist/frontend/index.js`; it never
collects or serves `map-layer.tsx`, `legend.tsx` or `panel.tsx` source. The API serves an enabled integration's
`dist/web/index.mjs`, `assets/` files and message files under
`GET /api/integration-files/<id>/<digest>/<path>`, only files recorded when the
integration was loaded, whose bytes match the digest, and never through a
symbolic link. The web app can load an installed integration's bundle from that
route with a native `import()`; the bundle compiles against `@openmapx/web-sdk`
and uses the page's React, MUI, query client and map through the shared-module
registry. Such code runs on the application's origin with the signed-in user's
authority, which CSP cannot narrow. The app-local integration API
is unavailable to installed extensions. Static SVG previews and host-rendered
manifest fields remain supported.

The host fills the plain object `globalThis.__openmapxShared` with `react`,
`react/jsx-runtime`, `react-dom`, `maplibre-gl`, `@mui/material`,
`@mui/material/styles`, `@mui/material/utils`, `@mui/material/colors`,
`@emotion/react`, `@emotion/styled`, `@tanstack/react-query` and
`@openmapx/web-sdk` (`SHARED_SPECIFIERS`). It also shares the single-component
`@mui/material/<Name>` paths in `SHARED_MUI_SUBPATHS`, such as
`@mui/material/Box`; a deeper path is not shared. `openmapx-ext build` rewrites
these imports to registry reads and refuses other subpaths of shared libraries.
The [external guide](./building-an-external-extension.md#shared-libraries-and-styling)
describes authoring imports.

The digest covers the whole servable file set, including assets and messages;
responses use immutable caching. The service worker caches these files so
installed UI works offline like built-in UI. The registry loads only when at
least one installed integration ships web code.

## Lifecycle: discovery, loading, and hosting

The runtime owner of integrations is the **integration host** inside the API
server (`apps/api/src/integration-host.ts`). It runs the full lifecycle at boot,
and a reduced version on reload.

### 1. Discovery

The host scans each configured integration directory (`integrations/` for
built-ins, the mounted `custom_integrations/` for community installs), reads every
`manifest.json`, and skips directories that begin with `_` or have no manifest.
Discovery runs no integration code. An integration that later fails during
setup is still known to the host by ID.

### 2. Validation and ordering

Each manifest is validated. The required invariants are minimal: an `id`, at
least one `domain`, and a `healthCheck` whenever the integration declares a
required (non-optional) service dependency. Invalid manifests are skipped with a
warning rather than aborting the boot. Surviving integrations are then
**topologically sorted** by `dependencies` so each loads after the integrations
it depends on; a dependency cycle, or a dependency that is not installed, drops
the affected integration with a warning.

Before any integration loads, the host also performs a fail-fast check: if any
discovered manifest declares secret config fields but the secrets key is
missing or unusable, boot aborts with a clear remediation message rather than failing later on
a user request.

### 3. Per-integration setup

For each integration in dependency order the host:

1. resolves config through the cascade and emits advisory warnings for missing
   required keys or out-of-enum values (never blocking);
2. builds the per-integration clients (logger, HTTP, cache, and a `db` handle
   only when the manifest requires `postgis`);
3. resolves the `requires` entries against the service registry and capability
   bindings (see below);
4. assembles the `IntegrationContext` and, if the integration has a backend entry
   point, imports it and awaits `setup(ctx)`.

A disabled integration (its `enabled` config resolves to `false`) is recorded but
never set up. A failing installed integration is left out of the new generation;
a failing built-in aborts staging. During an install/update job, failure of the
integration being installed fails the job and rolls it back. Installed import
and setup share a 60-second limit, with a setup warning at 10 seconds.

### 4. Serving

The host then exposes the integration surface to the rest of the API:

- `GET /api/integrations` lists the enabled integrations and their metadata,
  alongside the framework's shared localized strings.
- Integration-defined routes are served through a single mini-router
  (`/api/integrations/:id/*`). Fastify cannot register routes at runtime, so the
  host catches the wildcard and dispatches to the matching `registerRoute`
  handler. This allows reload without registering new Fastify routes.
- Health checks are seeded a few seconds after boot and refreshed on an interval.

### Reload versus restart

In development, `POST /api/integrations/reload` re-runs discovery and setup.
The host builds a detached generation, then synchronously swaps its registry,
dynamic routes, POI registrations, and event subscriptions before retiring the
old generation. A staging/setup failure leaves the serving generation untouched. Failures after
activation require inspecting the serving state; reload is not a transaction
across the database, host configuration and every follow-up index. Config
and binding changes therefore take effect without exposing a partially rebuilt
host. Built-in backend imports are cache-busted by the entry file
mtime and size. Changes only in transitive modules can remain in the ESM cache;
restart the API when those changes are not reflected.

Installed backend reads verify the bytes against the recorded SHA-256, write
them to `<cache>/<integration-id>/<sha256>/index.mjs` and import that path.
The cache is rebuilt at boot; unchanged code is not imported twice in a process.
A checkout placed by hand in the community directory is not loaded.

### Safe mode and recovery

`OPENMAPX_SAFE_MODE=1` or `openmapx control safe-mode on` starts the API without
installed integrations and the web app without installed UI; built-ins load.
Three unclean exits in ten minutes, counted only after a boot started loading
installed code, put the next boot in safe mode. The `safe-mode` attention item
names the integration when known. A watchdog exits when the event loop remains
blocked beyond its threshold.

`POST /api/admin/safe-mode/leave` leaves safe mode, but returns 409 while the
environment variable forces it. `openmapx extensions disable <id>` queues a
disable job; `--offline` works without the API and requires PostGIS. See the
[operator recovery guide](../administration/safe-mode.md).

## Capability requirement resolution

Each `requires` entry is resolved once at load time and exposed to the
integration through `ctx.getRequiredService(key)`. The resolution rules:

- **`{ service: "<id>" }`** is satisfied when that specific service is installed
  and enabled. The lookup key is the service id.
- **`{ capability: "osm-query", optional: true }`** allows several engines.
  The dependency match identifies the first eligible provider in auto order.
  Use the platform endpoint for the live primary and the shared Overpass
  client for fallback.
- **Other `{ capability: "<cap>" }` entries** automatically select a sole
  provider. Multiple providers leave the requirement unresolved until an
  administrator picks a binding. The host logs a warning meanwhile. The
  lookup key is the capability name.
- **`{ optional: true }`** that goes unresolved falls through silently. The
  integration chooses whether to use a declared public fallback, omit that
  capability or report unavailability. A fallback must retain source-policy and
  privacy controls.

Inside `setup`, an integration reads the resolved target and applies its own
fallback:

```ts
export function setup(ctx: IntegrationContext) {
  const engine = ctx.getRequiredService("routing-engine");
  const baseUrl = engine?.url ?? (ctx.config.baseUrl as string) ?? PUBLIC_FALLBACK;
  // … register a provider that calls baseUrl
}
```

A resolved entry returns `{ serviceId, url, enabled }`, where `url` is the
service's address on the private Docker network. Whether a `capability`
requirement with several candidates resolves (except for `osm-query`) depends on the
administrator's **binding**: the stored `(integration, capability) → service`
mapping chosen in the admin panel. The host loads all bindings once at startup
and re-reads them on reload. The full binding workflow is documented on the
[Integrations & bindings](../administration/integrations-administration.md#capability-bindings)
page.

## Built-in versus installed

The host treats the two install locations differently, and the
`isBuiltIn` flag on a loaded integration drives the distinction:

- **Built-in integrations** ship in the repository under `integrations/`. They
  run directly from workspace TypeScript source. The host imports their
  `index.ts`; no separate integration build is needed. They carry `quality: "built-in"`.
- **Community integrations** are installed by the operations agent in its
  integration store, `infra/docker/state/ops-agent/custom-integrations/`, which
  records the SHA-256 of every file it installs; the API mounts the store
  read-only at `custom_integrations/` and serves only files that match. Their
  manifests and assets are discovered, and a backend bundle the manifest
  declares at `dist/backend/index.mjs` is verified against the recorded digest,
  copied into the API's code cache and imported into the API process. Installed
  backend code is trusted like a built-in: it runs with the process's database
  credentials, application secrets and network access, so operators install only
  integrations they trust. Before the import, the API refuses a bundle that
  imports anything but the SDK, `zod` and Node built-ins; that check gives an
  honest packaging mistake a clear error and is not a sandbox. A failing
  installed integration is left out while the rest load; a failing built-in
  aborts a reload. Host and Docker operations are separately owned by the
  operations agent. A community integration must declare a minimum `platform`
  version in its manifest; if the running platform's major version differs, or
  its minor is lower, the host skips the integration with a warning. The platform version uses simple
  `major.minor` semantics: the major is bumped for breaking protocol changes,
  the minor for additive ones. This protocol version is independent of product,
  npm package and extension release versions. The portable
  `@openmapx/extension-contracts` package supplies the canonical authoring types,
  validators and structural JSON Schemas; it does not expose host services or
  grant runtime privileges. See the [external extension guide](./building-an-external-extension.md)
  for standalone tooling and the current publication status.

Installing and managing community integrations is an administrator task; see
[Community extensions](../administration/community-extensions.md).

The remaining differences are the public-SDK import boundary, protocol-version
checks for installed code, and failure handling (installed failures are left out;
built-in failures abort staging). Installed code runs in the API process and
web app origin with full access. Installed routes use the wildcard dispatcher
and are absent from the committed OpenAPI document.
