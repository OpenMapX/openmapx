---
title: Building an external extension
description: "Build, test and package backend providers, browser slots and container services outside the OpenMapX repository."
sidebar_position: 5
---

# Building an external extension

An extension combines integrations and optional container services in an
`extension.json`. Built-in and installed integrations use the same `setup(ctx)`
and slot contracts. Installed backend code imports the public
`@openmapx/integration-sdk`; browser code imports `@openmapx/web-sdk`.
For work inside the monorepo, use [Writing an integration](./writing-an-integration.md).

## What you can build

| Surface               | Examples                                                                                                             |
| --------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Backend providers     | Routing, geocoding, weather, transit, photos, reviews, knowledge, POI search, rides and other existing typed domains |
| Integration routes    | HTTP endpoints under `/api/integrations/<id>/…`                                                                      |
| Browser slots         | Map layers, legends, panels and map controls, with search categories and layer-selector declarations                 |
| Scheduled acquisition | Refresh an integration's own tables or captured cache results                                                        |
| Container services    | A routing engine, feed server or other process, connected through approved grants                                    |

Native phone surfaces (trip notifications, Android Auto templates and background
navigation) and the fixed layer set of `/car` are outside this extension surface.
A completely new provider domain needs an OpenMapX change.

## Trust model

:::warning[Install only code you trust]
Installed integration code runs inside the API process and installed UI runs in
the web app's own origin, with full access to the instance and its users' data.
The install review discloses this access. Import checks catch packaging mistakes;
they do not sandbox code.
:::

Built-in code ships with OpenMapX. A **verified** entry comes from the default
catalogue, pins the exact manifest SHA-256 and has been reviewed for that version;
every service `ref` must be a full 40-character commit. Other entries are
**community**. Verified and community integrations execute the same way: the tier
records who reviewed the bytes, and is not a security audit. See the operator's
[trust tiers](../administration/community-extensions.md#trust-tiers).

## Set up

Choose an id for each extension, integration and service. OpenMapX reserves
all built-in integration and service ids, `core`, `openmapx`, every id starting
with `openmapx-`, and the fixed path segments under `/api/admin/extensions/`.
New built-in ids use the `openmapx-` prefix so unreserved bare ids stay free
for authors. Use a publisher prefix to avoid collisions with other authors.
Scaffolding, bundling, validation and installation reject reserved ids.

Use Node.js 24 or newer. After confirming the desired packages are published,
install the author CLI and scaffold one of these shapes:

```bash
npm install -g @openmapx/extension-cli
openmapx-ext scaffold provider my-weather --domain weather --out ./extensions
openmapx-ext scaffold engine my-router --out ./extensions
openmapx-ext scaffold overlay my-overlay --out ./extensions
```

The provider scaffold contains a backend adapter and fixture test; the engine
adds `service/service.json`. Its sample protocol returns a single leg and supports
alternatives. The adapter declines intermediate stops and unsupported routing
constraints so another provider can handle them. The overlay adds browser slots, messages, a migration
and a scheduled task. Each generated project includes its own `package.json`,
TypeScript configuration and validation workflow. Install its development
dependencies before running the scripts.

Before publication, build and pack the packages from an OpenMapX checkout:

```bash
pnpm --filter @openmapx/extension-cli pack --out /tmp/extension-cli.tgz
pnpm --filter @openmapx/extension-contracts pack --out /tmp/extension-contracts.tgz
pnpm --filter @openmapx/integration-sdk pack --out /tmp/integration-sdk.tgz
pnpm --filter @openmapx/web-sdk pack --out /tmp/web-sdk.tgz
```

In the generated project, install `/tmp/extension-cli.tgz`,
`/tmp/extension-contracts.tgz` and `/tmp/integration-sdk.tgz` as development dependencies instead of registry versions;
an overlay also needs `/tmp/web-sdk.tgz`. Install the generated TypeScript, Vitest
and browser peer dependencies too. SDKs and the CLI belong in `devDependencies`.
Libraries your implementation imports belong in `dependencies`, so packaging
can collect their licences into `dist/licenses.json`.

For example, in the generated provider directory, install all unpublished
packages together so the SDK's contracts dependency resolves locally:

```bash
npm install --save-dev /tmp/extension-cli.tgz /tmp/extension-contracts.tgz /tmp/integration-sdk.tgz
```

For an overlay, include `/tmp/web-sdk.tgz` in that same install command.
Fill in the generated `LICENSE` year and copyright holder before distribution;
`validate` and `package` warn while those template values remain.

## Backend code

Export `setup` from `src/backend/index.ts`. A minimal provider with a fixed
endpoint looks like this:

```ts
import type { IntegrationContext } from "@openmapx/integration-sdk";
import { createWeatherProvider } from "./provider.js";

export function setup(ctx: IntegrationContext): void {
  ctx.registerWeatherProvider(
    createWeatherProvider({
      http: ctx.http,
      endpoint: "https://weather.example.org/current",
    }),
  );
}
```

That endpoint is illustrative: replace it with a fixed, reviewed provider URL.
The generated provider project instead reads a configurable `endpoint` setting
and passes it to `ctx.http`, which guards configured public destinations too.
Replace the example endpoint before release. A private endpoint must be one of
the integration's declared and resolved services delivered by the same extension
package; setting `endpoint` alone does
not authorize a private host (see [Choosing the HTTP path](#choosing-the-http-path)).
Registrars validate the provider's shape. The bundle leaves only the SDK and its
subpaths, `zod` and its subpaths, and Node built-ins external; other libraries are
bundled. Do not import OpenMapX host internals.

The `ctx` an installed integration receives has exactly the members of the SDK's
`IntegrationContext`, as a frozen object: do not assign to it or store state on
it. The services built-in orchestrators use to order, monitor and police other
providers (provider order, provider health, metrics, other integrations' data-use
policy, peer discovery, the attribution index, disclosures and the
cross-integration event bus) are not part of it. This is the contract, not an
isolation boundary; see the [trust model](#trust-model).
`createMockIntegrationContext` from `@openmapx/integration-sdk/testing` has the
same members, so a test cannot pass on a member the host does not provide; unlike
the host's context, a test may replace them.

`resolveIntegrationContributors` and the media capture helpers credit only your
own declared data sources. An integration that serves data it did not acquire
itself, such as feeds of the platform's MOTIS or Transitous instance reached
through `ctx.resolvePlatformEndpoint`, declares each served feed as one of its
own `dataSources` so it can credit it.

`ctx.registerRoute("GET", "/items", handler)` serves
`/api/integrations/<id>/items` through the dynamic dispatcher. Installed routes
are absent from the committed OpenAPI document. Validate parsed input and return
only fields your public contract promises. See [Integration context](./integration-system.md#the-integration-context).

An installed bundle's import and `setup()` share a 60-second deadline; setup
emits a warning after 10 seconds. Keep acquisition out of setup. Provider calls
have host deadlines, including calls to built-ins, and run in an async context
that gives logs the integration id. Cooperate with cancellation; a deadline
cannot stop synchronous JavaScript.

### Declining a request and validating payloads

Import `ProviderDeclinedError` from `@openmapx/integration-sdk/errors`:

| Reason        | Meaning                                               | Provider health           |
| ------------- | ----------------------------------------------------- | ------------------------- |
| `no-coverage` | The request lies outside geographic coverage          | Non-counted input outcome |
| `no-data`     | Within coverage, no usable data of the requested kind | Non-counted input outcome |
| `unsupported` | The requested mode or option is unsupported           | Non-counted input outcome |
| `unavailable` | A required service is missing                         | Counts as a failure       |

The fallback chain can try the next provider for each reason. Parse the upstream
shape first (`parseProviderPayload` / `parseProviderRecords` from the HTTP
subpath). A well-shaped answer without usable rows declines with `no-data`;
a wrong shape is a payload error. Do not turn malformed data into an empty
success or a non-counted decline.

In particular, `parseProviderRecords` treats a nonempty list whose every row
fails its schema as a payload error. Validate optional-reading schemas before
deciding that otherwise valid weather rows lack the required usable readings.

### Weather readings

`WeatherProvider` and its response types come from
`@openmapx/integration-sdk/weather`. Current weather requires `temperature`,
`weatherCode` and `time`; `feelsLike`, `humidity`, `pressure`, `windSpeed`,
`windDirection`, `windGusts`, `precipitation`, `cloudCover` and `isDay` are optional.
An hourly point requires `time`, `temperature` and `weatherCode`;
`precipitationProbability`, `precipitation`, `windSpeed`, `windDirection`,
`cloudCover` and `pressure` are optional. A daily point requires `date`,
`weatherCode`, `temperatureMax` and `temperatureMin`; `timeZone`,
`precipitationSum`, `windSpeedMax`, `sunrise` and `sunset` are optional.
Daily `date` is the location's calendar date, with an IANA `timeZone` when known.
Forecast methods return `{ points, source, contributors }`, with receipts on
individual points. Missing readings stay absent and must be rendered as absence,
never as zero; preserve a measured zero. Do not invent a weather code or required
temperature to manufacture a usable point.

`weatherCode` remains a required number in the host's WMO weather-code
vocabulary. Hosts render codes `0–6`, `45`, `48`, `51`, `53`, `55–57`, `61`,
`63`, `65–69`, `71`, `73`, `75`, `77`, `80–86`, `89`, `90`, `95–97`, `99` with
condition descriptions and Meteocons icons. This includes WMO 4677 present-weather
codes `4` (smoke), `5` (haze) and `6` (dust). Other numeric codes keep the generic
Unknown description and overcast icon. When the source does not identify day or
night, hosts choose the icon variant from the sun's position at the place and
time, so omit `isDay` rather than guessing it. Preserve the source's code rather
than substituting a made-up known code.

### Choosing the HTTP path

Use `ctx.http` (or its injected `HttpClient`) for fixed-host credentialed,
quota-bound, binary and tile requests, and `ctx.upstreamRuntime` for quota-bound
acquisition. `fetchJson` from the SDK's HTTP subpath is for public, unkeyed JSON
on a fixed provider host. `ctx.http` also accepts URLs from data or configuration
under its destination guard. Use `safeFetch*` from that subpath when you need
feed-specific private-mirror authorization, final-URL metadata or its download helpers.

`ctx.http` bounds responses and deadlines. Credential-bearing headers refuse
redirects by default. Response methods can explicitly allow trusted redirect
hosts; those redirects reject URL credentials and HTTPS downgrades and remove
Authorization, Cookie and Proxy-Authorization after a cross-origin hop. Custom
credential headers still need careful allowlisting. Every hop validates HTTP(S),
rejects URL credentials, blocks non-public literal and DNS addresses (including
loopback, private, link-local, CGNAT, multicast, unspecified and IPv6 unique-local
addresses), and pins the checked DNS answers to the socket. Hosts of this
integration's enabled, declared and resolved service requirements delivered by the
same extension package are exempt. The host checks agent-recorded ownership;
missing ownership, core services, other packages' services and arbitrary
configured private URLs grant no exemption.
Redirects into an exempt host require the previous hop's host to be exempt too.
Destination refusals have `name: "HttpDestinationError"`, stable
`code: "HTTP_DESTINATION_REFUSED"` and `reason: "policy" | "resolution"`, without
the URL, addresses or credentials. The class is
exported from `@openmapx/integration-sdk/errors`; check the code when errors cross
bundle boundaries, where class identity may differ.

`safeFetchJson`, `safeFetchText` and `safeFetchTextResponse` validate HTTP(S),
reject private/non-public literal and resolved addresses by default, pin checked
DNS addresses to sockets, and recheck every redirect. They bound the body and
total deadline. The SDK supplies the transport. `safeFetchJson` always parses the
complete response. Use `safeFetchTextResponse` for text and response metadata,
including when you need to verify a digest before parsing. `allowPrivateHosts` is an explicit exception for an authorized
private feed mirror, not a default for arbitrary configuration. When credentials
are sent, supply `allowedRedirectHosts` and, for same-origin credentials,
`allowedRedirectOrigin`; the private-address guard alone does not stop credential
forwarding. Avoid credentials in URLs. The provider HTTP gate refuses raw `fetch`
and direct runtime imports of `http`, `https`, `http2` (including their `node:`
forms), `undici`, `axios`, `got` and `node-fetch`. It also checks literal
`process.getBuiltinModule` calls. The other lint gate requires captured cache writes through a writer
from `captureCacheWriter` (in-tree code may also use `withCache`), so results retain their source receipts.

### Routing maneuvers

Import `ROUTE_MANEUVER_TYPES`, `ROUTE_MANEUVER_MODIFIERS` and `RouteStep` from
`@openmapx/integration-sdk/routing`. The constants describe the current vocabulary;
`maneuver.type` and `maneuver.modifier` remain strings so future values are valid.

| Types                                                                       | Host interpretation                                                                |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `depart`, `arrive`                                                          | Start and destination                                                              |
| `turn`, `continue`, `new name`, `end of road`, `use lane`, `notification`   | Directional arrow from the modifier, or straight fallback                          |
| `merge`, `on ramp`, `off ramp`, `fork`, `keep`                              | Merge, branch or stay on the current road                                          |
| `roundabout`, `rotary`, `roundabout turn`, `exit roundabout`, `exit rotary` | Enter, turn at or leave a roundabout; entry geometry supplies the roundabout glyph |
| `stairs`, `elevator`                                                        | Pedestrian or indoor guidance                                                      |

Modifiers are `uturn`, `sharp right`, `right`, `slight right`, `straight`,
`slight left`, `left` and `sharp left`. For a U-turn, send
`{ type: "turn", modifier: "uturn" }`. Unknown types/modifiers retain the host's
generic directional/straight fallback. The web and mobile car projection use
the same guidance glyph vocabulary.

Set `roundaboutExitCount` to the positive, 1-based exit ordinal on the entry
step (`roundabout` or `rotary`), for example `3` for the third exit. Omit it when
the engine does not know the count. Use `exit roundabout` or `exit rotary` for a
separate leaving step and omit its count: repeating it can misidentify another
entry. Preserve `coordinates`, `bearingBefore`, `bearingAfter` and `drivingSide`
when supplied so the host can draw the circulation and exit angle. A
`roundabout turn` is a small roundabout represented as an ordinary directional turn.

### Routing contributors from several sources

Import `withRoutingContributors` from `@openmapx/integration-sdk/routing`, and
`snapshotContributors` and `contributorsForRecords` from
`@openmapx/integration-sdk/attribution`. Capture
the supplying-source metadata **before** each acquisition. For an answer built
from A and B, put the actual captured receipts on every record:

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

These are record transformations inside your adapter; `a`, `b`, `combined` and
the receipts are its acquired values. `withRoutingContributors(provider, capture)`
snapshots an envelope before the call and fills absent record receipts. It
preserves explicit record contributors (including `[]`); it cannot discover
which source supplied a mixed leg or step. Assign those yourself, including
`fieldContributors` where fields differ, and keep geometry spans when joining
route geometry. See [Composed route geometry receipts](./writing-an-integration.md#composed-route-geometry-receipts)
and [licensing](./licensing.md).

### Scheduled tasks and own tables

Register `ctx.schedule(name, { cron | everyMs, deadlineMs }, async run => …)`
inside setup, pass `run.signal` to acquisition and check it between steps.
Only one run of a task runs at once. Interrupted runs fail at restart; missed
ticks are not replayed. Activity lists `integration_task_run` records, pruned
after 30 days; this is separate from the admin job runner.

Declare `database.migrations: true` or a PostGIS requirement to get `ctx.db`.
An integration's schema is `ext_<id>`, with hyphens replaced by underscores
(`extensionSchemaName`). Ship `migrations/0001_init.sql`, then consecutively
numbered `NNNN_lower_case_name.sql` files, without gaps or repeats (lowercase
letters and digits are allowed in names). Pending files run in order, in one
transaction before setup, without the statement timeout, and are recorded in
`extension_migration`. Never edit an applied file. Migrations must leave the
previous code able to run: a failed update can restore files after migrations
have committed and show a schema-ahead attention item. `ctx.db.transaction(fn,
{ timeoutMs })` uses a small pool separate from single statements. See
[integration databases](./integration-system.md#database-migrations).

### Personal data

1. Link person-owned rows to the platform `"user"` table with `ON DELETE CASCADE`.
2. Register `ctx.registerSubjectDataHandler({ export, erase })` for data that
   cannot cascade. The database records erasures owed while a handler is
   unreachable and replays them when it loads. Keep-data uninstall is refused
   while erasures are pending. Erasures arriving after uninstall are not replayed:
   kept data must cascade or be removed.
3. Export calls handlers of loaded extensions and lists the ones it could not
   ask. Declare catalogue entries in `subjectData.registrations`.

The schemas are included in whole-database backups, outside the platform's drift
gates and released-migrations lock. See [backup and restore](../administration/backup-and-restore.md).

### Settings and secrets

Declare integration keys in `configSchema`; read resolved values from `ctx.config`
and credentials from `ctx.secrets.get(key)`. Mark credentials
`"x-openmapx-secret": true`; never log them. Extension-level forwarding is
described under [Extension settings](#extension-settings-config).

### Data-use policy

An operator can disallow sources by licence class (non-commercial, unclear
rights). The host removes tagged items from JSON responses, but not from tiles,
images or other binary responses, untagged payloads or the upstream calls you
make. Check the policy yourself before each acquisition and in every route that
serves a source's data. `ctx.getDisallowedSourceIds?.()` resolves to the IDs of
your own declared sources (and your integration id, where a source carries it)
that the policy currently disallows, including sources you add at runtime with
`ctx.setDataSources`. The set covers the source IDs you declare: IDs are not
namespaced, so a source ID you share with another integration carries that ID's
policy. Read it per request, because the operator can change the policy at any
time:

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

`httpError` comes from `@openmapx/integration-sdk`. Declare each source's
`commercialUse` and other licence fields accurately, since the policy is
computed from them.

## Web code

Export one slot map from `src/web/index.tsx`:

```tsx
import { defineWebIntegration } from "@openmapx/web-sdk";
import { MapLayer } from "./map-layer.js";
import { Legend } from "./legend.js";
import { Panel } from "./panel.js";

export default defineWebIntegration({ mapLayer: MapLayer, legend: Legend, panel: Panel });
```

Declare `frontend.entry: "dist/web/index.mjs"`, `webPlatform: "1.0"` and the
matching `mapLayer`, `legend`, `panel: { detents?: "list" | "place" }` or
`mapControl` fields in the manifest. A panel receives `{ params, close }`;
`usePanel().open(params)` opens it, unless navigation is active or it has crashed.
A map control renders exactly one `MapControlButton` or `null`; portal dialogs.
The host also supports `sharedMapLayer`, `searchCategory`, `layerSelector` and
`overlay` metadata; these do not add arbitrary new slot names.

The overlay helpers (`setOverlayLayerVisible`, `runOverlayTransaction` and the
overlay hooks) take an overlay id. An installed integration may pass only the id
of the overlay it declares itself. The host does not enforce this yet; a later
host release may ignore other ids, and that is not a contract change.

### Shared libraries and styling

`openmapx-ext build` rewrites shared imports to reads from the plain object
`globalThis.__openmapxShared`. Shared specifiers are:

```text
react                       react/jsx-runtime
react-dom                   maplibre-gl
@mui/material               @mui/material/styles
@mui/material/utils         @mui/material/colors
@emotion/react              @emotion/styled
@tanstack/react-query        @openmapx/web-sdk
```

The single-component `@mui/material/<Name>` paths listed in
`SHARED_MUI_SUBPATHS` from `@openmapx/web-sdk/shared` are shared too, including
`@mui/material/Box`. Deeper paths are refused. Import one MUI component per
module and one icon per import (for example `@mui/icons-material/Place`). Icons
are bundled. Dependencies that bring a private React or MUI copy, including
`@mui/system`, fail the build. `next`, `next-intl` and the host's stores are not
shared APIs; use SDK hooks. MapLibre's stylesheet is already loaded.

<details>
<summary>Shared MUI component and hook subpaths</summary>

Each name below is accepted as `@mui/material/<Name>` by the current SDK:

```text
Accordion  AccordionActions  AccordionDetails  AccordionSummary  Alert
AlertTitle  AppBar  Autocomplete  Avatar  AvatarGroup
Backdrop  Badge  BottomNavigation  BottomNavigationAction  Box
Breadcrumbs  Button  ButtonBase  ButtonGroup  Card
CardActionArea  CardActions  CardContent  CardHeader  CardMedia
Checkbox  Chip  CircularProgress  ClickAwayListener  Collapse
Container  CssBaseline  Dialog  DialogActions  DialogContent
DialogContentText  DialogTitle  Divider  Drawer  Fab
Fade  FilledInput  FormControl  FormControlLabel  FormGroup
FormHelperText  FormLabel  GlobalStyles  Grid  Grow
Icon  IconButton  ImageList  ImageListItem  ImageListItemBar
InitColorSchemeScript  Input  InputAdornment  InputBase  InputLabel
LinearProgress  Link  List  ListItem  ListItemAvatar
ListItemButton  ListItemIcon  ListItemSecondaryAction  ListItemText  ListSubheader
Menu  MenuItem  MenuList  MobileStepper  Modal
NativeSelect  NoSsr  OutlinedInput  Pagination  PaginationItem
Paper  Popover  Popper  Portal  Radio
RadioGroup  Rating  ScopedCssBaseline  Select  Skeleton
Slide  Slider  Snackbar  SnackbarContent  SpeedDial
SpeedDialAction  SpeedDialIcon  Stack  Step  StepButton
StepConnector  StepContent  StepIcon  StepLabel  Stepper
SvgIcon  SwipeableDrawer  Switch  Tab  TabScrollButton
Table  TableBody  TableCell  TableContainer  TableFooter
TableHead  TablePagination  TablePaginationActions  TableRow  TableSortLabel
Tabs  TextField  TextareaAutosize  ToggleButton  ToggleButtonGroup
Toolbar  Tooltip  Typography  Zoom  useAutocomplete
useMediaQuery  usePagination  useScrollTrigger
```

</details>

`*.module.css` classes are scoped by the build. Plain CSS is global: prefix
selectors by hand. CSS is embedded into the single browser bundle, and supported
assets are inlined. The runtime entry is always `dist/web/index.mjs`; unbundled
TSX or the retired `dist/frontend/index.js` is never installed.

### Map, messages and lifecycle

Use `useMapIds()` to prefix every source, layer and image with `ext:<id>:`;
MapLibre ids occupy a shared namespace. Register attribution through SDK hooks
for the records actually drawn, preserving captured receipts on cached data.
Ship UI strings in `messages/<locale>.json`; `useTranslations()` resolves them
under `integrations.<id>`, with English fallback. `labelKey` resolves there
first, including for built-ins. Manifest metadata uses `strings/`.
Ship source logos under `assets/` and reference them with `dataSources[].logoAsset`.

Register `registerMapClickMode` in an effect and return its remover. A disabled,
crashed or unmounted slot must release the map. Every slot instance has an error
boundary; a crash removes it for the session and logs to the console.
`useIntegrationStorage` uses `openmapx:ext:<id>:` and
`integrationDatabaseName(id)` names the IndexedDB database. Both are cleared
on account deletion in that browser; storage otherwise spans accounts in it.

The app loads the web bundle, assets and messages through
`/api/integration-files/<id>/<digest>/<path>`, with immutable caching. The digest
covers the whole servable file set. The shared registry loads only when an
installed integration ships UI; the service worker caches these files for offline
use as it does built-in UI. In the mobile shell, page geolocation, microphone,
notifications and wake lock are disabled; use SDK bridge-backed functions such
as `useCurrentLocation`, `useVoiceInput` and `useWakeLock` where available.

### Testing browser code

`@openmapx/web-sdk/testing` provides `provideWebSdkHost`, not a map simulator or
panel factory. Supply only the members your component uses; missing members throw.
For example, a small hand-written fake for an effect that adds/removes a source
and a button that opens its panel:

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

Render your component with your test renderer, assert the source registration
and `panel.open` arguments, then unmount and assert cleanup. Add the map methods
and SDK members the component actually calls. Use the backend SDK's
`createMockIntegrationContext` and fixture HTTP client for provider and scheduled
task tests; these unit fakes do not establish host/browser integration behavior.

## Services

Services run in containers with their own network, a required literal memory
limit, a 512-process limit, `no-new-privileges` and no Linux capabilities by default.
Set file ownership when building the image and start as a non-root user.
If a capability is essential, request it by name in `container.capAdd`, for
example `["CHOWN"]`. The install review lists each name and the security rating
reflects its risk. `ALL` is forbidden in `capAdd`. Compose keeps
`cap_drop: ["ALL"]` even when it adds approved names back through `cap_add`.

Every access beyond the default requires an administrator-approved grant:

| Request                         | Grant identifier                                   |
| ------------------------------- | -------------------------------------------------- |
| `requests.hostPaths[]`          | `host-path:<source>:ro` or `host-path:<source>:rw` |
| `container.networkMode: "host"` | `host-network`                                     |
| `container.devices[]`           | `device:<path>`                                    |
| `container.gpu`                 | `gpu`                                              |
| Each `container.capAdd[]`       | `capability:<NAME>`                                |
| `container.privileged`          | `privileged`                                       |
| `container.logging`             | `logging`                                          |
| `requests.platformServices[]`   | `platform-service:<id>`                            |
| `requests.reachableByPlatform`  | `reachable-by-platform`                            |
| `requests.peerServices`         | `peer-services`                                    |
| `requests.database.roles[]`     | `database-role:<name>`                             |

`openmapx-ext validate service/service.json --kind service` prints
`Grants an admin must approve: <ids>` (or `none`). Community services cannot
claim a built-in id, use `bindMounts`, or request paths reaching the Docker
socket, secrets directory or agent state. Use named volumes or
`requests.hostPaths` for explicit read-only/read-write directories.

Publish each service image so that anyone can pull it without logging in. The
host pulls community images with an empty Docker configuration, never with its
own registry credentials, and Compose never pulls on its own. An image that
needs a login fails the install, update or enable before any container starts,
with:

```text
The image <image>:<tag>@<digest> of <extension-id> could not be pulled without credentials. Community images must be publicly pullable. Docker reported: <reason>
```

`<reason>` is the first line Docker printed, with credentials removed. It tells
a private image from a mistyped reference, a name that does not resolve or a
registry's rate limit.

`reachable-by-platform` joins `openmapx-extensions`, shared with API,
data-manager and other granted extensions: those extensions can reach one another.
`platform-service:<id>` joins the selected built-in's `openmapx-ext-<service-id>`
network. Other extensions granted that target share it too, so its own
authentication remains essential. Request `postgis` for PostgreSQL or
`overpass` for the preferred local OSM interpreter (regol-server or Overpass).
The latter grant sets `OVERPASS_URL` and `OPENMAPX_OSM_QUERY_ENGINE` on your
service. Skip queries when the engine is `none`.
`peer-services` joins `openmapx-peers-<extensionId>`.
See [grants and networks](./service-manifest.md#grants-and-networks) for the
trade-offs, limits and host-network proxy implications.

Database roles use `connectionKey` (default `DATABASE_URL`), delivered as a
Docker secret with `<KEY>_FILE`; it cannot be a `configSchema` property.
Privileges are `create-schema:<schema>` and `use-schema:<schema>`; the search
path contains the created schemas, used schemas, then `extensions`. Reserved
names include `public`, `tiles`, `data_manager`, `drizzle`, `extensions`,
`information_schema`, `postgres`, the published data-manager schemas and their
`__staging`/`__previous` copies, and prefixes `pg_`, `ext_`, `openmapx_`.
Provisioned roles cannot run `CREATE EXTENSION` or `ALTER EXTENSION`. See
[database roles](./service-manifest.md#database-roles).

Optional services are registered and reviewed but not started until the operator
enables them in Services. Container health is part of status; installation waits
for enabled services to report healthy, or to run unchanged for 30 seconds when
they have no health check. The retired `authRequired` and
`readiness` fields have no role in this flow. Service and integration ids, role
names and schema names belong to the extension that first installed them.

### Extension settings (`config`)

Declare `config[]` in `extension.source.json`. Keys are lowerCamel, at most
64 characters, and target component fields or a supported platform capability:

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

This entry requires the same manifest to declare the service and its provided
capability. Integration targets use `integration:<id>` and the integration's
config key. Match each target's secret declaration; secret entries have no
default. A non-secret, non-generated entry with `"default": ""` marks an
optional setting; left empty it is not set on its targets, so each target's own
configuration applies: the value set in that component's own settings, or else
its schema default. `generated` requires `secret` and creates 64 lower-case
hexadecimal characters once, retained across updates and reinstalls. The review
collects required human inputs; platform-generated database connections are
separate. Managed component fields are edited through the extension's Settings,
not the component form. See [service configuration](./service-manifest.md#configschema).

## Build, lint, validate, package, bundle

Run the generated project's lint, type check and tests before building:

```bash
openmapx-ext lint .
npm run check-types
npm test
openmapx-ext build .
openmapx-ext validate .
openmapx-ext package . --out ../my-weather.tar.gz
openmapx-ext check-install ../my-weather.tar.gz
```

`validate` follows `build` because declared bundles must exist. Without a backend
entry, lint checks only for deprecated SDK use in TypeScript, TSX and JSX files
under `src/`. Direct HTTP client imports and raw `fetch` use both count toward
the `raw-fetch` exception. Lint exceptions
live in `openmapx-lint.json` at the project root: `providerHttp` entries name
`raw-fetch`, `credentialed-fetch-json` or `null-island`; `cacheWrites` entries
cover captured-cache exceptions. Each needs an exact positive `count` and a
nonempty `reason`; stale counts fail.

The deterministic archive contains `manifest.json`, generated
`openmapx-artifact.json`, declared `dist/backend/index.mjs` and/or
`dist/web/index.mjs`, optional generated `dist/licenses.json`, migrations,
`assets/**`, `messages/<locale>.json`, `strings/` and legal files. Authoring
sources, tests, `node_modules`, workflows, READMEs and source maps stay out.

| File kind      | Limit from `INTEGRATION_ARCHIVE_LIMITS`                        |
| -------------- | -------------------------------------------------------------- |
| Backend bundle | 32 MiB                                                         |
| Web bundle     | 16 MiB                                                         |
| Migrations     | 200 files, 1 MiB each                                          |
| Messages       | 100 files, 256 KiB each                                        |
| Assets         | 512 files, 8 MiB each, at most 8 path segments below `assets/` |
| Archive paths  | 512 characters                                                 |

Install admission also limits compressed and expanded archives to 200 MiB and
rejects links, path escapes, missing declared files and undeclared runtime code.

### Release recipe with a computed hash

Run `openmapx-ext check-install ../my-weather.tar.gz` on the final archive.
It runs the bundled host installer, installed-directory validator and backend
import scanner in a temporary store, prints each step, and exits non-zero on
refusal. It cleans up the store, preserves the archive and never executes the
bundle. This catches host admission and packaging errors; use a CLI matching
your intended host. It does not establish runtime setup, migration, service,
UI, target-host ownership, grant or binding acceptance. Continue with the
disposable-host tests below.

The packager writes the archive path, not its SHA-256. Compute the hash from the
final bytes and replace the scaffold's artifact URL and hash in
`extension.source.json` before bundling:

```bash
shasum -a 256 ../my-weather.tar.gz
openmapx-ext bundle --input extension.source.json --out extension.json
openmapx-ext validate extension.json --kind extension
```

Set `integrations[].artifact` to the immutable release asset URL,
`integrations[].sha256` to the computed 64-character hash and
`integrations[].id` to the manifest id. Set the release version and commit-pin
each service. Services from the same repository must all use the same ref.
Mixing a pinned ref with an omitted ref also fails validation. `bundle --input` validates the complete document, including
configuration, and cannot be mixed with metadata/component flags; it does not
hash or upload the archive. Invalid input leaves existing output untouched.
Repackaging unchanged input produces the same artifact bytes; verify the hash
again if any input changes.

## Test in a local development host

Use a disposable development instance and its administrator session. Install a
packaged archive with the host's CLI from the OpenMapX repository root, then
reload the development API:

```bash
pnpm openmapx integrations install ../my-weather.tar.gz --artifact
curl -X POST http://localhost:3001/api/integrations/reload
```

Check the integration registry, exercise its provider/route and inspect the
rendered slots and console. Rebuild and repackage a change, install the archive
again and reload; remove a standalone integration with
`pnpm openmapx integrations remove my-weather`. A hand-copied checkout in the store
is not admitted. Production uses authenticated lifecycle operations; the reload
endpoint is development-only.

For the full extension, use the review fingerprint deliberately. These commands
default to `https://DOMAIN`; against a local development API, add the loopback
origin to each:

```bash
DEV="--api-origin http://localhost:3001 --allow-loopback-http --session-file <session-file>"
pnpm openmapx extensions preview <id> $DEV
pnpm openmapx extensions install <id> --confirmation <fingerprint> $DEV
pnpm openmapx extensions update <id> --confirmation <fingerprint> $DEV
pnpm openmapx extensions remove <id> --keep-data $DEV
```

Preview prints `Confirmation: <fingerprint>`. Supply nonsecret settings with
`--set <key>=<value>` and secret files with `--set-file <key>=<path>`. A changed
snapshot needs a new review. Removal requires exactly one of `--keep-data` and
`--remove-data`. A queued job is acceptance; check Activity for its final result.
See [operator admission and request lifetime](../administration/community-extensions.md#preview-admission-and-failures).

If installed code breaks the API, turn on safe mode (this restarts the API) and
disable the culprit offline (requires PostGIS):

```bash
pnpm openmapx control safe-mode on
pnpm openmapx extensions disable <id> --offline
```

Then leave safe mode as [safe mode](../administration/safe-mode.md) describes.
Safe mode leaves built-ins running and omits installed
backend and UI code. Three unclean exits in ten minutes after installed-code
loading starts also trigger it; see [safe mode](../administration/safe-mode.md).

## Publish

Publish the archive and `extension.json` as release assets after testing their
actual downloads. Give the catalogue entry a `changelog` URL. Publish a
pre-release as a separate entry with `prerelease: true`; operators opt in for
that extension with `openmapx extensions prereleases <id> on` (stored in
`extensions.prereleaseOptIn`). Request a reviewed, hash-pinned entry in the
default catalogue for the verified tier, with every service pinned to a full
commit. New versions need new review and hashes.

To let OpenMapX's nightly install smoke exercise your extension, publish an
acceptance program as the asset `openmapx-acceptance.mjs` beside
`extension.json`. The install and restore checks match the catalogue entry's
manifest URL and SHA-256 against `scripts/ci/extension-acceptance.json` in the
OpenMapX repository and verify the program's SHA-256 before running it. Update
that lock when changing the pinned catalogue snapshot. For a direct manifest
URL in the install check, supply the independently verified lowercase program
digest as `INSTALL_SMOKE_ACCEPTANCE_SHA256` or the workflow's `acceptance_sha256`
input. The smoke runs the program with Node in two modes: with `--settings`, it
prints one `key=value` line per extension setting the run needs (lines the
dispatcher passes take precedence); with `--api <base URL> --admin-cookie-file
<file> --compose-file <file> --phase install|reinstall|removed`, it checks the
running instance and exits 0 only when every check of that phase passes. The
smoke installs the extension, runs the `install` phase, removes it keeping its
data, reinstalls and runs `reinstall`, removes it with its data, runs `removed`
and then requires the database and Docker state to equal the state before the
install. The stack includes `martin`.

Only the separate revocation feed can disable an already installed copy. Its
`critical` advisory queues a disable unless remote disable is off; `removed`
raises attention. Neither deletes data. Catalogue denials block installs and
updates. See [publishing a revocation](../administration/community-extensions.md#publishing-a-revocation).

## Compatibility

`platform` covers manifests and the backend SDK; `webPlatform` additionally
covers the web SDK and shared-library majors when a web entry is declared.
The CLI checks an extension document's `webPlatform` whenever it is present.
It checks each integration's web requirement separately when the integration
ships a frontend entry. Backend imports must use a Zod entry point the host
exports, including the file extension for individual locales such as
`zod/v4/locales/de.js`.
Requirements use `major.minor`: the same major, with host minor at least the
required minor. Read the [compatibility promise](./extension-compatibility.md)
before depending on or changing SDK exports.
