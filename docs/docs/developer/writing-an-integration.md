---
title: "Add a built-in integration"
description: "Scaffold a working endpoint in the OpenMapX repository, test it locally and connect a real data source."
---

# Add a built-in integration

Use a built-in integration for a feature that ships with OpenMapX. To distribute a separate package, [build an external extension](./building-an-external-extension.md). This walkthrough uses the [development setup](./development-setup.md) and starts with a local endpoint that needs no API key or external service.

## Scaffold the integration {/* #quick-start-scaffold */}

From the repository root, run the scaffold once.

```bash
pnpm openmapx integrations scaffold openmapx-demo --domain knowledge
```

Open `integrations/openmapx-demo/`. The scaffold creates `manifest.json`, a TypeScript entry point, a workspace `package.json` and `strings/en.json`. Use an ID starting with `openmapx-` for new built-ins. The scaffold accepts lowercase letters, digits and single separating hyphens, beginning with a letter, up to 48 characters.

## Write the manifest

Replace the example manifest with the following. This removes the placeholder health check and documentation URL. The example uses no upstream data.

```json
{
  "id": "openmapx-demo",
  "version": "1.0.0",
  "quality": "built-in",
  "domains": ["knowledge"],
  "backend": { "routes": true }
}
```

Give the integration a name and a description in `strings/en.json` and supply matching keys in `strings/de.json`. The directory name and manifest ID must match. Declare every package imported by the integration and its tests in its own `package.json`.

## Implement `setup(ctx)`

The scaffold includes a cached ping handler. To start without a cache, replace `index.ts` with this implementation.

```ts
import type { IntegrationContext } from "@openmapx/integration-framework";

export function setup(ctx: IntegrationContext): void {
  ctx.registerRoute("GET", "/ping", async (_request, reply) => {
    reply.send({ ok: true, integration: ctx.id });
  });
}
```

The host prefixes the path with `/api/integrations/<id>`. Use literal method and path strings so the [API generator](./api-surface.md) can read them. This handler is public. For a signed-in route, pass `{ requireAuth: true }` as the fourth argument and check ownership of any requested records.

## Develop it in-tree

Install the new workspace member, then start or restart the development API.

```bash
pnpm install
pnpm -C apps/api dev
```

From a second terminal, call the route.

```bash
curl -fsS http://localhost:3001/api/integrations/openmapx-demo/ping
```

Expect `{"ok":true,"integration":"openmapx-demo"}`. For a 404, inspect the startup log for manifest validation or setup errors. Check `/api/capabilities` for the ID and enabled state. Restart after adding a directory because the watcher can only observe files it already knows.

## Connect a provider

A domain label groups integrations. To supply data to the existing interface, register a provider in `setup`. Choose the [contract for the domain](./integration-system.md#domains-and-provider-contracts), then inspect a working adapter. For example, [Valhalla](https://github.com/OpenMapX/openmapx/tree/main/integrations/routing-valhalla) separates registration from its routing client.

1. Declare the real upstream in `dataSources`, including the stable source ID, licensing, privacy policy and actual transmission of user data. Update English and German disclosures keyed by source ID. Document provider conditions before enabling live requests.
2. Declare any [service or capability requirements](./integration-system.md#capability-requirement-resolution). Put settings in `configSchema`. Mark credentials with `"x-openmapx-secret": true` and add `x-openmapx-setup` instructions when operators need to obtain a key.
3. Inject `ctx.http`, use `ctx.upstreamRuntime` for quota-bound requests and forward cancellation. Apply source policy before acquisition. [Choose the HTTP client](./integration-system.md#choosing-the-http-path) according to the credential, address and data type.
4. Validate the response before caching it. Capture the [actual contributors](./integration-system.md#captured-contributor-contract) at acquisition. Keep those credits with the returned fields through cache hits, merges and rendering.
5. Declare only supported modes, coverage and time constraints. Test success, an empty result, unsupported input, upstream failure, malformed data, rate limiting, cancellation and attribution using fixtures.

For a map layer, declare its [overlay and credits](./integration-system.md#map-overlays). Keep host imports within `@/integration-api/...`. For persistent personal data, follow the [storage and deletion requirements](./integration-system.md#personal-data-storage-declarations).

For interactive legends, import `OverlayLegend` from `@/integration-api/overlay/OverlayLegend` and its controls and keys from `@/integration-api/overlay/legendKit`. Build popup HTML with `buildPopup` from `@/integration-api/map/popup` or render `PopupCard` from `@/integration-api/components/PopupCard`. Follow the [legend and popup examples](./building-an-external-extension.md#show-a-legend-and-feature-details) with these in-tree imports. Check long labels at 320 px, keyboard selection and both color schemes.

## Verify a change

Run the integration's tests. Refresh the directory after changing manifests or English source descriptions and generate the API description if you added or changed a route. Inspect the new path and authentication classification.

```bash
pnpm -C docs directory
pnpm openapi:generate
pnpm check-openapi
pnpm check-declared-imports
pnpm check-provider-http
pnpm check-integration-cache-writes
pnpm check-data-flows
pnpm check-legal-tables
pnpm check-translations
```

Keep the lockfile and generated changes with the integration and run the [contribution checks](https://github.com/OpenMapX/openmapx/blob/main/CONTRIBUTING.md#quality-bar). A successful ping establishes registration only. Verify each feature in its actual client before submitting a change.

## Framing the map

Move the camera through the map context, never on the MapLibre instance directly:

```ts
import { useMap } from "@/integration-api/map/MapContext";

// Inside a React component:
const { flyTo, fitBounds } = useMap();
flyTo([lng, lat], 15);
fitBounds(
  [
    [west, south],
    [east, north],
  ],
  60,
  { maxZoom: 16 },
);
```

`fitBounds`' padding is breathing room _inside_ the visible area. The app subtracts the side panel, the mobile sheet, and the navigation chrome itself, so an integration never needs to know how wide the panel is. It also leaves the map's rotation unchanged. A user who aligned the map to the street grid keeps that alignment, so pass `{ bearing: 0 }` only for a view that has to be read north-up. A structural test (`apps/web/src/lib/cameraFramingGate.test.ts`) rejects raw `map.fitBounds`, `map.flyTo`, and `map.jumpTo` calls outside the few files that own a standalone map.

### Composed route geometry receipts

A combined route records `geometryContributors` as ordered `{ startIndex, endIndex, contributors }` spans. Both indices are inclusive and adjacent spans share an endpoint. Preserve the full attribution of each segment in caches, serialized routes and navigation state. A gap or a connecting edge between unequal endpoints has unknown ownership. Treat `[]` as authoritative. Only routes without spans can fall back to their captured geometry field credits. Keep distance, duration and summary credits separate. See [attribution placement](./licensing.md#attribution-placement).
