---
title: "Build an external extension"
description: "Scaffold, test and package a provider, add browser controls or services and prepare an extension manifest."
---

# Build an external extension

An extension groups one or more integrations and optional services in `extension.json`. Use the backend SDK for providers, routes and scheduled tasks. Use the web SDK for layers, legends, panels and map controls. New provider domains and native phone or car screens require changes to OpenMapX itself. For code in the main repository, [add a built-in integration](./writing-an-integration.md).

## Trust model

Installed backend code runs inside the API process. Browser code runs in the map's origin. Both have access to sensitive data. Test only code you trust, in a disposable instance. The SDK's import rules and the catalogue's [review levels](../administration/community-extensions.md#trust-tiers) provide no sandbox.

## Set up

Start with Node.js, npm and an [OpenMapX checkout with dependencies installed](./development-setup.md#clone-and-install). You can build and check a provider without starting Docker or connecting to a supplier.

Use a publisher prefix for extension, service and integration IDs. The host reserves built-in names, `openmapx-` prefixes and fixed route segments. See [reserved identifiers](https://github.com/OpenMapX/openmapx/blob/main/packages/extension-contracts/src/identifiers.ts).

### Create a weather provider

Run these commands at the repository root in one shell. This uses the SDK and CLI tarballs from your checkout. npm still needs the other dependencies or a populated local cache. Keep the printed directory if you want to continue working on the project.

```bash
work=$(mktemp -d)
echo "$work"
pnpm --filter @openmapx/extension-cli pack --out "$work/extension-cli.tgz"
pnpm --filter @openmapx/extension-contracts pack --out "$work/extension-contracts.tgz"
pnpm --filter @openmapx/integration-sdk pack --out "$work/integration-sdk.tgz"
mkdir "$work/bootstrap"
npm install --prefix "$work/bootstrap" --ignore-scripts "$work/extension-cli.tgz"
node "$work/bootstrap/node_modules/@openmapx/extension-cli/dist/cli.js" scaffold provider demo-weather --domain weather --out "$work"
cd "$work/demo-weather"
mkdir -p tools
mv ../extension-cli.tgz ../extension-contracts.tgz ../integration-sdk.tgz tools/
npm install --save-dev --ignore-scripts ./tools/extension-cli.tgz ./tools/extension-contracts.tgz ./tools/integration-sdk.tgz
```

Install the three tarballs together so npm can resolve the SDK's contracts dependency. Keep the CLI and SDKs in `devDependencies`. Put imported runtime libraries in `dependencies` so packaging can include their licence notices. Commit the tarballs with `package-lock.json` so `npm ci --ignore-scripts` can resolve the same files on a fresh checkout. You can switch to compatible registry versions if published.

### Build and check the archive

```bash
npm run lint
npm run check-types
npm test
npm run build
npm run validate
npm run package
npm run check-install
```

Expect a passing fixture test, `dist/backend/index.mjs`, `../demo-weather.tar.gz` and `Install check passed: demo-weather`. Validation checks the declared files after the build. The install check unpacks and inspects the archive in a temporary store without executing the bundle. Replace the template year and copyright holder in `LICENSE` before distributing it.

The scaffold's weather endpoint and metadata are examples. Replace the endpoint, response mapper, fixtures, licence, privacy URLs, country and keyed source disclosures together. Rerun the checks after each change. To try another example, replace `scaffold provider demo-weather --domain weather` in the setup commands and change the project directory to match the ID.

- `scaffold provider demo-search --domain geocoding` registers a local geocoder and a place resolver. After installation, select it first in **Admin → Integrations → Geocoding**. Search for **Sample Observatory** and open the result.
- `scaffold provider demo-facts --domain knowledge` adds a telescope fact to that fictional place. Install both examples to see it in place details. The two examples need no upstream credentials.
- `scaffold engine demo-router` pairs a routing provider with a service.
- `scaffold overlay demo-overlay` adds a map control to toggle a layer, a legend and a detail panel. Its `/items` route reads from a table created by the migration. The layer starts empty. A scheduled job deletes records older than 30 days every 15 minutes. Pack and install `@openmapx/web-sdk` alongside the other tarballs for this example.

To check all four packages together from a checkout, see [Qualify initial candidates](./package-releases.md#qualify-initial-candidates-without-publishing). The [external author fixture](https://github.com/OpenMapX/openmapx/tree/main/scripts/fixtures/external-author) includes a backend route, a localized panel and a table that survives a reinstall.

You can now [test the archive on a local host](#test-in-a-local-development-host) or adapt the provider below.

## Backend code

Export `setup` from `src/backend/index.ts`. This example uses a fixed public URL.

```ts
import type { IntegrationContext } from "@openmapx/integration-sdk";
import { createWeatherProvider } from "./provider.js";

export function setup(ctx: IntegrationContext): void {
  ctx.registerWeatherProvider(
    createWeatherProvider({
      http: ctx.http,
      endpoint: "https://api.example.com/v1/weather",
    }),
  );
}
```

Replace the example URL before release. The scaffold reads a configurable `endpoint` instead. Both paths use [`ctx.http`](#choosing-the-http-path) and require [approval for the upstream request](#approve-a-static-source). Private destinations must match resolved services that your integration declares and your extension supplies.

Bundle dependencies other than the SDK, `zod`, their subpaths and Node built-ins. Avoid host internals. The host freezes `IntegrationContext`. Keep your own state outside it. Use `createMockIntegrationContext` from `@openmapx/integration-sdk/testing` to substitute services in tests.

OpenMapX manages provider order, health, metrics, peer discovery, the attribution index and disclosures. Installed code cannot use these through the SDK or inspect another provider's data-use policy.

`resolveIntegrationContributors` and the media capture helpers credit only your own declared data sources. An integration that serves data it did not acquire itself, such as feeds of the platform's MOTIS or Transitous instance reached through `ctx.resolvePlatformEndpoint`, declares each served feed as one of its own `dataSources` so it can credit it.

`ctx.registerRoute("GET", "/items", handler)` serves `/api/integrations/<id>/items` through the dynamic dispatcher. Installed routes are absent from the committed OpenAPI document. Validate parsed input and return only fields your public contract promises. See [Integration context](./integration-system.md#the-integration-context).

The host warns after 10 seconds in `setup()`. Import and setup must finish within 60 seconds combined. Defer network work until a provider call or scheduled task. Provider calls have deadlines and logs carry the integration ID. Handle cancellation explicitly because deadlines cannot interrupt synchronous JavaScript.

To refuse invalid settings before Admin saves them, export `validateConfig(changes, config)` from your backend entry. Check only the keys in `changes`. The second argument contains the current configuration with the changes applied. Throw to refuse the save, without including values in errors. The host waits three seconds for the check and then shows a generic refusal. The wait cannot interrupt synchronous JavaScript, and a check that timed out keeps running, so return quickly and avoid network calls. This check runs only for a loaded backend when Admin sets configuration, credentials or integration-only extension settings. Also check required values in `setup` for installations, resets and changes made while unloaded.

### Declining a request and validating payloads

Throw `ProviderDeclinedError` from `@openmapx/integration-sdk/errors` when you cannot handle a request.

| Reason        | Meaning                                               | Provider health           |
| ------------- | ----------------------------------------------------- | ------------------------- |
| `no-coverage` | The request lies outside geographic coverage          | Non-counted input outcome |
| `no-data`     | Within coverage, no usable data of the requested kind | Non-counted input outcome |
| `unsupported` | The requested mode or option is unsupported           | Non-counted input outcome |
| `unavailable` | A required service is missing                         | Counts as a failure       |

The fallback chain can try the next provider for each reason. Parse the upstream shape first (`parseProviderPayload` / `parseProviderRecords` from the HTTP subpath). A well-shaped answer without usable rows declines with `no-data`; a wrong shape is a payload error. Do not turn malformed data into an empty success or a non-counted decline.

In particular, `parseProviderRecords` treats a nonempty list whose every row fails its schema as a payload error. Validate optional-reading schemas before deciding that otherwise valid weather rows lack the required usable readings.

### Weather readings

`WeatherProvider` and its response types come from `@openmapx/integration-sdk/weather`. Current weather requires `temperature`, `weatherCode` and `time`; `feelsLike`, `humidity`, `pressure`, `windSpeed`, `windDirection`, `windGusts`, `precipitation`, `cloudCover` and `isDay` are optional. An hourly point requires `time`, `temperature` and `weatherCode`. Its `time` is an instant with `Z` or an offset, and the points start with the current or the next step. `precipitationProbability`, `precipitation`, `windSpeed`, `windDirection`, `cloudCover` and `pressure` are optional. A daily point requires `date`, `weatherCode`, `temperatureMax` and `temperatureMin`; `timeZone`, `precipitationSum`, `windSpeedMax`, `sunrise` and `sunset` are optional. Daily `date` is the location's calendar date, with an IANA `timeZone` when known. Forecast methods return `{ points, source, contributors }`, with receipts on individual points. Missing readings stay absent and must be rendered as absence, never as zero; preserve a measured zero. Do not invent a weather code or required temperature to manufacture a usable point.

`weatherCode` remains a required number in the host's WMO weather-code vocabulary. Hosts render codes `0–6`, `45`, `48`, `51`, `53`, `55–57`, `61`, `63`, `65–69`, `71`, `73`, `75`, `77`, `80–86`, `89`, `90`, `95–97`, `99` with condition descriptions and Meteocons icons. This includes WMO 4677 present-weather codes `4` (smoke), `5` (haze) and `6` (dust). Other numeric codes keep the generic Unknown description and overcast icon. When the source does not identify day or night, hosts choose the icon variant from the sun's position at the place and time, so omit `isDay` rather than guessing it. Preserve the source's code rather than substituting a made-up known code.

The host also displays WMO 4677 code `10` as **Mist** with its own icon. When mapping a provider's conditions, keep mist distinct from haze (`5`) and fog (`45`).

### Choosing the HTTP path

Use `ctx.http` (or its injected `HttpClient`) for approved remote requests and `ctx.upstreamRuntime` for quota-bound acquisition. The host checks the destination, method, headers and parameters on each call. SDK helpers such as `fetchJson` and `safeFetch*` cannot use a remote operation grant. The host refuses redirects for these operations.

`ctx.http` bounds responses and deadlines. It validates HTTP(S), rejects URL credentials, blocks non-public literal and DNS addresses (including loopback, private, link-local, CGNAT, multicast, unspecified and IPv6 unique-local addresses), and pins the checked DNS answers to the socket. Only the hosts of enabled, declared and resolved services delivered by the same extension package are exempt from the private-address check. The host checks ownership recorded by the host CLI. Missing ownership, core services, other packages' services and arbitrary configured private URLs grant no exemption. Destination refusals have `name: "HttpDestinationError"`, stable `code: "HTTP_DESTINATION_REFUSED"` and `reason: "policy" | "resolution"`, without the URL, addresses or credentials. The class is exported from `@openmapx/integration-sdk/errors`; check the code when errors cross bundle boundaries, where class identity may differ.

`safeFetchJson`, `safeFetchText` and `safeFetchTextResponse` validate HTTP(S), reject private/non-public literal and resolved addresses by default, pin checked DNS addresses to sockets, and recheck every redirect. They bound the body and total deadline. The SDK supplies the transport. `safeFetchJson` always parses the complete response. Use `safeFetchTextResponse` for text and response metadata, including when you need to verify a digest before parsing. `allowPrivateHosts` is an explicit exception for an authorized private feed mirror, not a default for arbitrary configuration. When credentials are sent, supply `allowedRedirectHosts` and, for same-origin credentials, `allowedRedirectOrigin`; the private-address guard alone does not stop credential forwarding. Avoid credentials in URLs. The provider HTTP gate refuses raw `fetch` and direct runtime imports of `http`, `https`, `http2` (including their `node:` forms), `undici`, `axios`, `got` and `node-fetch`. It also checks literal `process.getBuiltinModule` calls. The other lint gate requires captured cache writes through a writer from `captureCacheWriter` (in-tree code may also use `withCache`), so results retain their source receipts.

### Routing maneuvers

Import `ROUTE_MANEUVER_TYPES`, `ROUTE_MANEUVER_MODIFIERS` and `RouteStep` from `@openmapx/integration-sdk/routing`. The constants describe the current vocabulary; `maneuver.type` and `maneuver.modifier` remain strings so future values are valid.

| Types                                                                       | Host interpretation                                                                |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `depart`, `arrive`                                                          | Start and destination                                                              |
| `turn`, `continue`, `new name`, `end of road`, `use lane`, `notification`   | Directional arrow from the modifier, or straight fallback                          |
| `merge`, `on ramp`, `off ramp`, `fork`, `keep`                              | Merge, branch or stay on the current road                                          |
| `roundabout`, `rotary`, `roundabout turn`, `exit roundabout`, `exit rotary` | Enter, turn at or leave a roundabout; entry geometry supplies the roundabout glyph |
| `stairs`, `elevator`                                                        | Pedestrian or indoor guidance                                                      |

Modifiers are `uturn`, `sharp right`, `right`, `slight right`, `straight`, `slight left`, `left` and `sharp left`. For a U-turn, send `{ type: "turn", modifier: "uturn" }`. On `arrive`, `left` and `right` give the side of the road. Unknown types/modifiers retain the host's generic directional/straight fallback. The web and mobile car projection use the same guidance glyph vocabulary.

End every leg with an `arrive` step. In English and German, the host replaces the texts of the `arrive` step in every leg but the last, so a stop is not announced as the destination. In other languages your texts stay as they are.

Set `roundaboutExitCount` to the positive, 1-based exit ordinal on the entry step (`roundabout` or `rotary`), for example `3` for the third exit. Omit it when the engine does not know the count. Use `exit roundabout` or `exit rotary` for a separate leaving step and omit its count: repeating it can misidentify another entry. Preserve `coordinates`, `bearingBefore`, `bearingAfter` and `drivingSide` when supplied so the host can draw the circulation and exit angle. A `roundabout turn` is a small roundabout represented as an ordinary directional turn.

Set `ferry: true` on every step that crosses by ferry, also when a route starts aboard. Ships sail beside the line on the map, and without the flag the host takes that for leaving the route and asks for new ones.

### Routing contributors from several sources

Import `withRoutingContributors` from `@openmapx/integration-sdk/routing`, and `snapshotContributors` and `contributorsForRecords` from `@openmapx/integration-sdk/attribution`. Capture the supplying-source metadata **before** each acquisition. For an answer built from A and B, put the actual captured receipts on every record:

```ts
const legA = {
  ...a,
  contributors: snapshotContributors(receiptsA),
  steps: a.steps.map((step) => ({ ...step, contributors: snapshotContributors(receiptsA) })),
};
const legB = {
  ...b,
  contributors: snapshotContributors(receiptsB),
  steps: b.steps.map((step) => ({ ...step, contributors: snapshotContributors(receiptsB) })),
};
const legs = [legA, legB];
const route = {
  ...combined,
  legs,
  steps: legs.flatMap((leg) => leg.steps),
  contributors: contributorsForRecords(legs),
};
```

These are record transformations inside your adapter; `a`, `b`, `combined` and the receipts are its acquired values. `withRoutingContributors(provider, capture)` snapshots an envelope before the call and fills absent record receipts. It preserves explicit record contributors (including `[]`); it cannot discover which source supplied a mixed leg or step. Assign those yourself, including `fieldContributors` where fields differ, and keep geometry spans when joining route geometry. See [Composed route geometry receipts](./writing-an-integration.md#composed-route-geometry-receipts) and [licensing](./licensing.md).

### Scheduled tasks and own tables

Register `ctx.schedule(name, { cron | everyMs, deadlineMs }, async run => …)` inside setup, pass `run.signal` to acquisition and check it between steps. Only one run of a task runs at once. Interrupted runs fail at restart; missed ticks are not replayed. Activity lists `integration_task_run` records, pruned after 30 days; this is separate from the admin job runner.

Declare `database.migrations: true` or a PostGIS requirement to get `ctx.db`. An integration's schema is `ext_<id>`, with hyphens replaced by underscores (`extensionSchemaName`). Ship `migrations/0001_init.sql`, then consecutively numbered `NNNN_lower_case_name.sql` files, without gaps or repeats (lowercase letters and digits are allowed in names). Pending files run in order, in one transaction before setup, without the statement timeout, and are recorded in `extension_migration`. Never edit or rename an applied file. Use the next number for each new migration. Migrations must leave the previous code able to run: a failed update can restore files after migrations have committed and show a schema-ahead attention item. `ctx.db.transaction(fn, { timeoutMs })` uses a small pool separate from single statements. See [integration databases](./integration-system.md#database-migrations).

### Personal data

1. Link person-owned rows to the platform `"user"` table with `ON DELETE CASCADE`.
2. Register `ctx.registerSubjectDataHandler({ export, erase })` for data that cannot cascade. The database records erasures owed while a handler is unreachable and replays them when it loads. Keep-data uninstall is refused while erasures are pending. Erasures arriving after uninstall are not replayed: kept data must cascade or be removed.
3. Export calls handlers of loaded extensions and lists the ones it could not ask. Declare catalogue entries in `subjectData.registrations`.

The schemas are included in whole-database backups, outside the platform's drift gates and released-migrations lock. See [backup and restore](../administration/backup-and-restore.md).

### Settings and secrets

Declare integration keys in `configSchema`; read resolved values from `ctx.config` and credentials from `ctx.secrets.get(key)`. Mark credentials `"x-openmapx-secret": true`; never log them. Extension-level forwarding is described under [Extension settings](#extension-settings-config).

### Data-use policy

An operator can disallow sources by licence class (non-commercial, unclear rights). The host removes tagged items from JSON responses, but not from tiles, images or other binary responses, untagged payloads or the upstream calls you make. Check the policy yourself before each acquisition and in every route that serves a source's data. `ctx.getDisallowedSourceIds?.()` resolves to the IDs of your own declared sources (and your integration id, where a source carries it) that the policy currently disallows, including sources you add at runtime with `ctx.setDataSources`. The set covers the source IDs you declare: IDs are not namespaced, so a source ID you share with another integration carries that ID's policy. Read it per request, because the operator can change the policy at any time:

```ts
async function assertAllowed(ctx: IntegrationContext, sourceId: string) {
  const disallowed = await ctx.getDisallowedSourceIds?.();
  if (disallowed?.has(sourceId)) throw httpError(451, "Disabled by the data-use policy");
}

ctx.registerRoute("GET", "/tiles/:z/:x/:y.png", async (req, reply) => {
  await assertAllowed(ctx, "example-radar");
  // … fetch and send the tile
});
```

`httpError` comes from `@openmapx/integration-sdk`. Declare each source's `commercialUse` and other licence fields accurately, since the policy is computed from them.

## Web code

Export one slot map from `src/web/index.tsx`:

```tsx
import { defineWebIntegration } from "@openmapx/web-sdk";
import { MapLayer } from "./map-layer.js";
import { Legend } from "./legend.js";
import { Panel } from "./panel.js";

export default defineWebIntegration({ mapLayer: MapLayer, legend: Legend, panel: Panel });
```

Declare `frontend.entry: "dist/web/index.mjs"`, `webPlatform: "1.0"` and the matching `mapLayer`, `legend`, `panel: { detents?: "list" | "place" }` or `mapControl` fields in the manifest. A panel receives `{ params, close }`; `usePanel().open(params)` opens it, unless navigation is active or it has crashed. A map control renders exactly one `MapControlButton` or `null`; portal dialogs. The host also supports `sharedMapLayer`, `searchCategory`, `layerSelector` and `overlay` metadata; these do not add arbitrary new slot names.

The overlay helpers (`setOverlayLayerVisible`, `runOverlayTransaction` and the overlay hooks) take an overlay id. An installed integration may pass only the id of the overlay it declares itself. The host does not enforce this yet; a later host release may ignore other ids, and that is not a contract change.

### Shared libraries and styling

`openmapx-ext build` rewrites shared imports to reads from the plain object `globalThis.__openmapxShared`. Shared specifiers are:

```text
react                       react/jsx-runtime
react-dom                   maplibre-gl
@mui/material               @mui/material/styles
@mui/material/utils         @mui/material/colors
@emotion/react              @emotion/styled
@tanstack/react-query        @openmapx/web-sdk
```

The single-component `@mui/material/<Name>` paths listed in `SHARED_MUI_SUBPATHS` from `@openmapx/web-sdk/shared` are shared too, including `@mui/material/Box`. Deeper paths are refused. Import one MUI component per module and one icon per import (for example `@mui/icons-material/Place`). Icons are bundled. Dependencies that bring a private React or MUI copy, including `@mui/system`, fail the build. `next`, `next-intl` and the host's stores are not shared APIs; use SDK hooks. MapLibre's stylesheet is already loaded.

The [shared module definitions](https://github.com/OpenMapX/openmapx/tree/main/packages/web-sdk/src) list the supported MUI subpaths. Prefix global styles with your integration ID or use scoped `*.module.css` classes.

### Show a legend and feature details

Import the [shared UI parts](./ui-guide.md) from `@openmapx/web-sdk`. Use `OverlayLegend` for the layer switch and the host’s **Hide legend** action. Inside it, use `LegendSwitch` for a sublayer, `LegendChoice` for one value and `LegendFilters` for any number of values. Choices with more than four options open a menu. Set `menu` for shorter lists with long labels. Use `LegendScale` for ordered values and `LegendKey` for separate symbols.

For example, the overlay scaffold uses the same color for the point and its key. In the legend slot, call `const t = useTranslations()` and place this key inside `OverlayLegend`.

```tsx
<LegendKey items={[{ color: PRIMARY_BLUE_HEX, label: t("legendItem") }]} />
```

Show `LegendStatus` with `state="unavailable"` after a failed request. Reserve `state="empty"` for a successful request with no results. Keep [map credits](./integration-system.md#crediting-an-overlays-sources) visible when the legend is hidden.

Use `PopupCard` for React content or pass `buildPopup({ title })` to MapLibre’s `setHTML`. Both accept translated plain text, escape it and omit links outside HTTP and HTTPS. Use `figure` for a short value, `rows` for labeled facts and `notes` for caveats. Pass only the output of `buildPopupCreditsHtml` as the optional second argument to `buildPopup`. In React, put `AttributionStrip` inside `PopupCard`. Existing overlays using `buildPopupCard` for a declarative popup can keep that helper.

### Map, messages and lifecycle

Use `useMapIds()` to prefix every source, layer and image with `ext:<id>:`; MapLibre ids occupy a shared namespace. Register attribution through SDK hooks for the records actually drawn, preserving captured receipts on cached data. Ship UI strings in `messages/<locale>.json`; `useTranslations()` resolves them under `integrations.<id>`, with English fallback. `labelKey` resolves there first, including for built-ins. Manifest metadata uses `strings/`. Ship source logos under `assets/` and reference them with `dataSources[].logoAsset`.

Register `registerMapClickMode` in an effect and return its remover. A disabled, crashed or unmounted slot must release the map. Every slot instance has an error boundary; a crash removes it for the session and logs to the console. `useIntegrationStorage` uses `openmapx:ext:<id>:` and `integrationDatabaseName(id)` names the IndexedDB database. Both are cleared on account deletion in that browser; storage otherwise spans accounts in it.

The app loads the web bundle, assets and messages through `/api/integration-files/<id>/<digest>/<path>`, with immutable caching. The digest covers the whole servable file set. The shared registry loads only when an installed integration ships UI; the service worker caches these files for offline use as it does built-in UI. In the mobile shell, page geolocation, microphone, notifications and wake lock are disabled; use SDK bridge-backed functions such as `useCurrentLocation`, `useVoiceInput` and `useWakeLock` where available.

### Testing browser code

`@openmapx/web-sdk/testing` provides `provideWebSdkHost`, not a map simulator or panel factory. Supply only the members your component uses; missing members throw. For example, a small hand-written fake for an effect that adds/removes a source and a button that opens its panel:

```tsx
import type { Map as MapLibreMap } from "maplibre-gl";
import { afterEach, vi } from "vitest";
import { provideWebSdkHost } from "@openmapx/web-sdk/testing";

const map = { addSource: vi.fn(), removeSource: vi.fn(), getSource: vi.fn() };
const panel = { isOpen: false, open: vi.fn(), close: vi.fn() };
provideWebSdkHost({
  useMap: () => ({
    mapRef: { current: map as unknown as MapLibreMap },
    mapReady: true,
    styleVersion: 0,
    flyTo: vi.fn(),
    fitBounds: vi.fn(),
    zoomIn: vi.fn(),
    zoomOut: vi.fn(),
    resetBearing: vi.fn(),
  }),
  usePanel: () => panel,
});
afterEach(() => provideWebSdkHost({}));
```

Render your component with your test renderer, assert the source registration and `panel.open` arguments, then unmount and assert cleanup. Add the map methods and SDK members the component actually calls. Use the backend SDK's `createMockIntegrationContext` and fixture HTTP client for provider and scheduled task tests; these unit fakes do not establish host/browser integration behavior.

## Services

The engine scaffold includes `service/service.json`. Supply a publicly pullable image, its digest as `container.digest`, a literal memory limit and the smallest set of [grants and networks](./service-manifest.md#grants-and-networks) the process needs. The host pulls community images without registry credentials. Request [database roles](./service-manifest.md#database-roles) only for the schemas you need. A private endpoint used by your backend must be a declared and resolved service from the same package. To check the manifest, run `npx --no-install openmapx-ext validate service/service.json --kind service`. Validation fails until you add the digest.

### Extension settings (`config`)

Keep each key’s `generated` flag and ownership stable across releases. Adding a service or platform capability to an integration-only key moves it from Admin to the host, even if an integration still receives it. Removing the last host target has the opposite effect. Both changes require a new key, as does switching generation on or off. If you need the old value, read both keys in a transition release. See [Extension compatibility](./extension-compatibility.md).

Declare `config[]` in `extension.source.json`. Keys are lowerCamel, at most 64 characters, and target component fields or a supported platform capability:

```json
{
  "key": "feedToken",
  "secret": true,
  "generated": true,
  "targets": [
    { "component": "service:my-feed", "key": "FEED_TOKEN" },
    { "capability": "road-conditions-feed" }
  ]
}
```

This entry requires the same manifest to declare the service and its provided capability. Integration targets use `integration:<id>` and the integration's config key. Match each target's secret declaration; secret entries have no default. A non-secret, non-generated entry with `"default": ""` marks an optional setting; left empty it is not set on its targets, so each target's own configuration applies: the value set in that component's own settings, or else its schema default. `generated` requires `secret` and creates 64 lower-case hexadecimal characters once, retained across updates and reinstalls. The review collects required human inputs; platform-generated database connections are separate. For a managed field, follow the link in the integration form to **Extensions → Installed**, then open **Settings** for its extension. Edit integration-only settings there. For host-owned settings, use `openmapx ext settings <id>` on the host. See [service configuration](./service-manifest.md#configschema).

## Prepare the extension manifest

The deterministic archive contains `manifest.json`, generated `openmapx-artifact.json`, declared `dist/backend/index.mjs` and/or `dist/web/index.mjs`, optional generated `dist/licenses.json`, migrations, `assets/**`, `messages/<locale>.json`, `strings/` and legal files. Authoring sources, tests, `node_modules`, workflows, READMEs and source maps stay out.

| File kind      | Limit from `INTEGRATION_ARCHIVE_LIMITS`                        |
| -------------- | -------------------------------------------------------------- |
| Backend bundle | 32 MiB                                                         |
| Web bundle     | 16 MiB                                                         |
| Migrations     | 200 files, 1 MiB each                                          |
| Messages       | 100 files, 256 KiB each                                        |
| Assets         | 512 files, 8 MiB each, at most 8 path segments below `assets/` |
| Archive paths  | 512 characters                                                 |

Install admission also limits compressed and expanded archives to 200 MiB and rejects links, path escapes, missing declared files and undeclared runtime code.

### Release recipe with a computed hash

Run `npm run check-install` on the final package with a CLI matching the target host. It checks files and imports. You still need to test setup, migrations, services, grants, bindings, ownership and the UI on a disposable instance.

Compute the hash of the final archive. Before running `bundle`, edit `extension.source.json`. Set `integrations[].artifact` to the immutable release asset URL, `integrations[].sha256` to the 64-character hash and `integrations[].id` to the manifest ID. Set the release version and pin each service to a commit. All services from one repository must use the same ref.

In `services[]`, omit `optional` for a required service. Set `"optional": true` to let operators opt in later. Add `"default": "on"` to that same entry to start it on a fresh install unless the operator [skips it](../administration/community-extensions.md#browsing-and-installing). Only optional services accept this field. Updates keep the operator’s selection. Make sure the extension works with each optional service stopped.

Older hosts also advertise platform `1.0` but ignore `default` and leave optional services off. If automatic startup is essential, target a host that supports this field and check **Optional services to start** in `openmapx ext preview`.

```bash
shasum -a 256 ../demo-weather.tar.gz
npx --no-install openmapx-ext bundle --input extension.source.json --out extension.json
npx --no-install openmapx-ext validate extension.json --kind extension
```

The bundler validates the document, including its configuration. Use `--input` alone with `--out`. Invalid input leaves existing output untouched. Upload the archive separately. Recheck the hash whenever you rebuild.

## Test in a local development host

Start with a disposable instance. Review the ID and digest of `demo-weather.tar.gz`, then [install the archive on the host](../administration/community-extensions.md#standalone-integrations) and restart the API. After installation, check `GET /api/capabilities` for `demo-weather`. This confirms registration. The template has no separate weather page or route.

For a [development API](./development-setup.md) running directly on the host, stop the API and return to the repository. Set `SHA256` to the archive digest you reviewed. The host writes the package and its record under `infra/docker/state/host/`. Start the API with the default integration directory and verified records.

```bash
cd -
pnpm openmapx integrations install "$work/demo-weather.tar.gz" --artifact --sha256 "${SHA256:?Set the reviewed digest}"
pnpm -C apps/api dev
```

### Approve a static source

Replace the sample endpoint with one you have permission to query. Update the manifest and disclosures for that supplier before installing the archive. For a fixed `dataSources` entry, give the operator a declaration like this one. The example matches the weather scaffold and sends latitude and longitude rounded to four decimal places.

```json
[
  {
    "schemaVersion": 1,
    "extensionId": null,
    "integrationId": "demo-weather",
    "version": "1.0.0",
    "sourceId": "demo-weather",
    "origin": "https://api.example.com",
    "operations": [
      { "purpose": "query", "path": "/v1/weather", "query": { "lat": "number", "lng": "number" } }
    ]
  }
]
```

For a standalone archive, set `extensionId` to `null` and use the integration version. For an extension package, use the installed extension ID and extension version. Match `sourceId` to the integration's manifest. Use one declaration per integration with a single public HTTPS origin, including any port. Put the complete path in each operation. Only uncredentialed GET queries are supported. List each permitted query parameter and its [value type](https://github.com/OpenMapX/openmapx/blob/main/apps/api/src/services/remote-service-binding.ts). Keep credentials out of the declaration, headers and URL. The only permitted request headers are `Accept` and `User-Agent`. Built-in provider endpoints are reserved. A runtime catalogue uses [separate discovery and query approvals](../administration/community-extensions.md#read-public-data-from-another-server).

In **Admin → Settings**, add the entry to the **Remote extension operations** array, preserving any other entries, and save. Review the recipient, paths and parameters under **Approved source IDs**, select `remote.demo-weather.query` and save again. If **Local queries only** is on, review all recipients before turning it off separately. Remove the selection to stop requests. After an update or configuration change, verify the installed version, endpoint and operations and repeat the review. An unverified checkout cannot use these approvals.

### Request a reading

In **Admin → Integrations → Weather**, put the demo provider first and disable any providers that must not receive coordinates. Weather can fall back to another provider after a failure. Request a public location from the development API or substitute the managed instance’s HTTPS origin.

```bash
curl -fsS 'http://localhost:3001/api/integrations/weather/current?lat=52.52&lng=13.405'
```

Check `source` and `contributors` against your declared source. A result from another supplier means your provider did not answer. Allow five minutes for a cached response to expire before retesting the same point.

After replacing the local archive or removing it with `pnpm openmapx integrations remove demo-weather`, reload with `curl -fsS -X POST http://localhost:3001/api/integrations/reload`. This route is for development only.

For a full extension, follow the [operator installation guide](../administration/community-extensions.md). Review the exact fingerprint, services and grants. Supply nonsecret settings with `--set` and secret files with `--set-file`. Check each command’s exit status. Test updates, removal, reinstall and purge with disposable data. If a bundle prevents startup, use [safe mode](../administration/safe-mode.md).

## Publish

Publish the archive and `extension.json` as release assets. Test the actual downloads. If operators install from the manifest URL, give them [one that always serves the newest release](../administration/community-extensions.md#update-a-direct-install), because they can only update from that URL. Include a `changelog` URL in the catalogue. Give each pre-release a separate entry with `prerelease: true`. Operators can opt in with `openmapx extensions prereleases <id> on`. For the verified tier, request a review of a hash-pinned entry in the default catalogue. Pin every service to a full commit. New versions require fresh hashes and review.

Catalogue denials and the separate revocation feed block installs and updates of affected versions. A critical advisory also blocks enabling them. Neither stops an installed copy: its operator gets a warning and has to disable or update it. See [publishing a revocation](../administration/community-extensions.md#publishing-a-revocation).

### Test an extension in OpenMapX CI

To join the nightly install check, publish `openmapx-acceptance.mjs` beside `extension.json`. The install and restore checks match the catalogue entry's manifest URL and SHA-256 against [the acceptance file](https://github.com/OpenMapX/openmapx/blob/main/scripts/ci/extension-acceptance.json) and verify your program's SHA-256 before running it. Update that file when the pinned catalogue snapshot changes. For a direct manifest URL, supply the independently verified lowercase program digest as `INSTALL_SMOKE_ACCEPTANCE_SHA256` or the workflow's `acceptance_sha256` input.

The program runs under Node in two modes.

- With `--settings`, print one `key=value` line per required setting. Dispatcher values take precedence.
- With `--api <base URL> --admin-cookie-file <file> --compose-file <file> --phase install|reinstall|removed`, check the running instance and exit 0 only when every check for that phase passes.

The test installs the extension, removes it while keeping data, reinstalls it and finally removes it with its data. It compares the final database and Docker state with the state before installation. The stack includes `martin`.

## Compatibility

Set `platform` for the backend and manifest. Include `webPlatform` for a browser entry. Both use `major.minor` requirements. Match the host major and require only a minor it supports. During beta the SDKs can change in breaking ways. See [extension compatibility](./extension-compatibility.md) for where those changes are announced and how host updates treat your extension.
