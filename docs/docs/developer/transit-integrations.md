---
title: "Add a public transit provider"
description: "Implement stops, planning, real-time updates and platform evidence with the transit contracts."
---

# Add a public transit provider

Use `ctx.registerTransitProvider` for schedules, stops and planning in the `transit` domain. For live vehicle positions, alerts or trip deltas, use `ctx.registerRealtimeProvider` in `live-transit`. Both registrars are available to [built-in integrations](./writing-an-integration.md) and [installed extensions](./building-an-external-extension.md). Installed authors import types from `@openmapx/integration-sdk/transit` and register through the public context.

## The `TransitProvider` contract

Start with the [provider interface](https://github.com/OpenMapX/openmapx/blob/main/packages/integration-framework/src/contracts/transit-provider.ts) and an existing adapter such as [MBTA](https://github.com/OpenMapX/openmapx/tree/main/integrations/transit-mbta). A provider combines an ID, prefix, coverage, role, priority, capabilities and attribution with methods for the operations it supports.

### Descriptor fields

- **`id`**: a stable provider identifier, conventionally the same as the integration id (`"transit-mbta"`). It names the provider in health tracking, metrics, and the operator's data-use policy.
- **`prefix`**: a short, colon-terminated namespace stamped onto every id this provider emits (`"mb:"`, `"myr:"`). Stops, routes, and trips come back as `mb:70061`. The orchestrator routes a by-id lookup straight back to the provider whose prefix the id starts with, so prefixes must be unique to one provider in practice.
- **`coverage`**: either `{ bbox: [minLng, minLat, maxLng, maxLat] }` or `{ all: true }`. The bbox is the geographic envelope the provider can answer for; `{ all: true }` makes it eligible for every request (MOTIS and the global catalogs use this). Keep a regional bbox tight: wide envelopes make it eligible for requests outside its useful coverage.
- **`role`** determines operation policy. Spatial selection orders `baseline`, `regional`, `fallback`, then `enrichment`. An empty baseline plan ends the search unless the planner declares a street extract with `getCoverage()`.
- **`priority`** sorts providers within the same role for spatial selection; lower values run first, with provider ID as the final tie-breaker. Prefix lookup sorts by priority.
- **`planningMetadata`** optionally identifies the planner's `source`, `instance`, `datasetEpoch` and supported `rentalFormFactors`. Keep these tied to the active dataset so rental filters and refresh requests cannot use stale identities. If you need a network request to discover rental types, implement `refreshRentalFormFactors()`. OpenMapX calls it before reading planning options or matching rental filters. Keep metadata getters free of network requests and cache the result per instance.
- **`capabilities`**: a `TransitCapabilities` object declaring which optional methods you actually implement (below).
- **`attribution`**: an `Attribution[]` for the feeds this provider redistributes, normally produced from the manifest's `dataSources` (see [Attribution and freshness](#attribution-and-freshness)).

### Capabilities

Advertise only methods you implement. Check each constraint independently, including transfers, accessibility, bike carriage, rentals, time semantics, paging, refresh and exact-trip resolution. Missing `planningFeatures` means advanced constraints are unsupported. Never silently drop a required constraint to obtain a result.

For an anchored departure request, implement `getDeparturesAt`. A current-only provider must decline the operation. For journey reconstruction, bind the requested trip, station sequence and scheduled times to the same provider and dataset epoch. Keep directions and stop-specific route lookups within the request budget.

For the departures of a place, OpenMapX asks `searchStopsByName` for its name and `getStopsNearby` for the stops within 500 m. It keeps the stops that name the place and asks for a board at each. Implement `getStopsNearby` even with a name search, because a search can miss a stop your feed spells differently. If a stop's board already covers the stops of the same name beside it, set `stationBoards`. OpenMapX then asks at one stop first and leaves out the stops of that name and those the departures state as their `stop`.

Pass the caller's signal through HTTP, cache refreshes and subrequests. Respect quota and source policy. Preserve the `MobilityResult` envelope, actual source IDs, credits, freshness and partial failures. A real empty result, unsupported method and acquisition failure have different meanings.

### Per-feed attribution

When one integration fronts many feeds, each with its own license, implement `getFeedAttribution()`:

```ts
getFeedAttribution?(): Promise<Record<string, ProviderAttribution>>;
```

The keys must match the exact feed identities your records carry. Capture that lookup before acquisition, then stamp each stop/departure/journey/alert with its own canonical `contributors` before caching or merging. Current frontend registry metadata must not rewrite old records. A proven uniform supplier can stamp its single-source receipt at the adapter boundary; a heterogeneous MOTIS result needs actual per-item feed evidence. Missing/unknown feeds cannot inherit all provider credits. Keep required notices and explicit canonical parent source identity alongside each receipt.

## How the orchestrator picks a provider

The transit orchestrator (`integrations/transit/orchestrator.ts`) collects every registered `transit` provider via `ctx.getIntegrationsByDomain("transit")` and selects among them with two strategies, depending on the request:

- **By id (prefix routing).** For a lookup keyed on a single ID (`getStop`, `getRoute` or a trip update), the orchestrator sorts providers by priority and returns the first whose `prefix` the id starts with and that is currently healthy. Because the id already encodes its origin (`mb:70061`), this dispatches straight back to the provider that minted it.
- **By area (bbox + priority).** For a spatial request (stops near a point, a journey plan, vehicles in view or area alerts), the orchestrator keeps every provider whose `coverage` overlaps the request bbox (`{ all: true }` always overlaps), then sorts by role, priority and ID. For a **journey plan** it filters by requested planning capabilities, tries eligible providers in that order and returns the first usable plan. Failed calls and empty regional plans allow the next eligible planner to answer. A managed MOTIS street extract can defer a request outside its boundary. Inside that boundary, its empty plan still allows fallback because timetables are configured separately. For **fan-out** queries (stops in an area, vehicle radar, area alerts) it queries the matching providers in parallel and merges, de-duplicating stops that appear in more than one feed. Local MOTIS and its Transitous fallback are alternatives. See [transit engine coverage](../guides/transit-engines.md#hosted-transit).

Coverage overlap is a plain rectangle-intersection test, so a tight `coverage.bbox` scopes a provider out of unrelated requests. Provider calls are timed and recorded in the host health tracker. Counted failures can open its circuit; eligible half-open probes allow recovery. Valid empty results, input/policy rejection and quota denial must not count as upstream failures, and a cancelled call never reaches provider health.

## The `RealtimeProvider` contract

Use the [real-time provider interface](https://github.com/OpenMapX/openmapx/blob/main/packages/integration-framework/src/contracts/realtime-provider.ts). Match live observations to the exact source, route, trip and stop. Preserve provider timestamps and distinguish published schedules from predictions. Honor unsupported prefixes. Keep service alerts and vehicle updates separate when either source is missing or stale.

### Attribution and freshness

Preserve the [acquired contributor list](./integration-system.md#captured-contributor-contract) and apply source policy again when serving cached results. Changing the selected feed must also change the visible attribution. Never label a cached observation as current just because the cache read succeeded.

## Journey platform enrichment

`RealtimeCapabilities.journeyPlatforms` and `getJourneyPlatforms(journey)` return event evidence indexed by the complete baseline journey's stop sequence. The transit route caches only the baseline, then applies policy-allowed, healthy platform providers within a 750 ms budget. Enrichment clones the data, attaches field contributor receipts and retains baseline timing/identity. Disabling a source prevents its cached assignments from being published.

The opt-in `live-transit-delfi-siri` integration downloads one fixed Rhein-Ruhr feed through `IntegrationContext.http.getStream` and `upstreamRuntime`. Acquisition runs detached from requests under a shared lease and quota (one per four minutes, at most 15 per hour), with conditional HTTP requests and 64 compact cache buckets. No user journey is sent upstream. XML is streamed with namespace checking, DOCTYPE rejection and byte/depth/record ceilings. Cached deliveries expire after ten minutes; delivery timestamps older than 30 minutes are rejected.

Matching requires an allowlisted DELFI feed tag, a single train number, the MOTIS service date, normalized line, complete ordered DHID station roots and identical supplied aimed event times at every call. Repeated calls match by position; ambiguous candidates, extra calls and cancelled journeys yield nothing. Names, operator labels and `VisitNumber` do not establish identity. Overnight service-date disagreement fails closed.

`TransitPlatformEvidence` distinguishes `schedule`, `correction` and `realtime`. Realtime requires an expected/actual event and a source record no older than five minutes. Older records can supply schedules/corrections for up to 24 hours, never replace known MOTIS realtime platforms, and keep their original `recordedAt`. Conflicting realtime sources retain MOTIS. The shared selector drives timeline, boarding/alighting, transfer guidance and platform alerts. Captures carry this information in the bridge protocol. Existing capture ownership remains unchanged. Browser capture queries refresh the current and up to three upcoming journeys every 30 seconds, so a feed warmed after navigation starts can update future boarding guidance too. The native refresh service also polls journey captures for hosted itineraries without an itinerary refresh token; it keeps the selected itinerary and sends no refresh POST in that case.

Refresh handles remain signed and bound to their original request and provider. A same-provider refresh preserves `freshness.isPartial` through replay and successor tokens. A replacement search evaluates coverage again. `POST /plan/refresh` caches the exact successor body before retiring the old state. Concurrent callers serialize using a distributed lease (local mutex only without an upstream runtime). Provider unavailability returns retryable 503; invalid/expired handles remain terminal. Both clients reject `fallbackOccurred` during navigation. Native ambiguous retries are limited to three attempts within the two-minute replay window.

The [official DELFI dataset entry](https://www.govdata.de/suche/daten/delfi-realtime-siri-et-rhein-ruhr) and [mirror licence](https://stc.traines.eu/mirror/german-delfi-siri/LICENSE.txt) differ in the detail they provide. Verify the applicable version, attribution, share-alike and service-use conditions before enabling the mirror. Keep it disabled by default. Quarantine only known invalid station and code combinations. Never infer platform identity from a station name, arithmetic on an identifier or a high track number alone.

## Verify an adapter

Use a mock `IntegrationContext` and fixture responses through the host HTTP client. Cover the methods you advertise, mapper output, exact source receipts, policy exclusion, cancellation, missing credentials and shutdown during an in-flight request. Test the planning role and advanced constraints through the orchestrator when adding planning support.

Keep generated upstream clients behind the adapter's transport boundary. Entur uses its private [native Geocoder SDK](./entur-geocoder.md); OTP uses the repository's generated GraphQL client. Regenerate from their committed snapshots and run the corresponding focused checks when their contracts change. Do not hand-edit generated operations or add a separate network fallback.

A fixture test does not establish live agency coverage, current provider credentials or MOTIS promotion readiness. Record those runtime checks separately.
