# @openmapx/web-sdk

The contract an installed OpenMapX integration's browser bundle compiles against: hooks, components and helpers for map layers, legends, panels and map controls, typed by the `WebSdk` interface.

Inside OpenMapX the web app provides every export. A bundle built for OpenMapX contains none of this package's code: each import of `@openmapx/web-sdk` becomes a read of the host object the page put into its shared-module registry, so a bundle uses the same React, MUI theme, query client, map and settings as the page around it.

For a source checkout, [pack the SDK and its companion dependencies](https://docs.openmapx.org/developer/building-an-external-extension/#create-a-weather-provider) and install those tarballs in your extension. If a compatible version is available on npm, use `npm install --save-dev @openmapx/web-sdk`.

`openmapx-ext build` leaves this package external through the shared-module registry. Never bundle it into an extension. Its seven peer dependencies use the host's versions and instances.

Use TypeScript's `moduleResolution: "Bundler"` and include `"geojson"` in an explicit `types` list for this browser SDK; `NodeNext` with library checking enabled fails inside a MapLibre dependency's declarations.

The SDK's major version matches the `webPlatform` protocol major. During beta the SDK can change in breaking ways; each breaking change is announced in the release notes with what to change. See [extension compatibility](https://docs.openmapx.org/developer/extension-compatibility/) for the protocol and the beta change policy. The exported `api-report.json` records the public surface used by `openmapx-ext lint`.

The installer accepts an artifact with browser code. An author ships it as one prebuilt, bundled file, `dist/web/index.mjs`, which the manifest declares as `frontend.entry`, together with the `manifest.webPlatform` it was built for. The declaration and the file must match: a declared entry without the file, the file without the declaration, or any other file below `dist/web/` is refused.

## Entry points

| Entry point                 | What it is                                                                                                                            |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `@openmapx/web-sdk`         | Everything a bundle uses at run time, plus the contract's types (`WebSdk`, `WebIntegrationModule`, `PanelProps`, `IncidentAlert`, …). |
| `@openmapx/web-sdk/shared`  | `SHARED_SPECIFIERS`, `SHARED_MUI_SUBPATHS`, `isSharedSpecifier` and `WEB_SDK_EXPORTS`, for build tools.                               |
| `@openmapx/web-sdk/testing` | `provideWebSdkHost`, for unit tests outside the app.                                                                                  |

`./shared` and `./testing` are refused inside a web bundle; only the package root and the other shared specifiers may be imported there.

A bundle's default export names the slots it fills:

```ts
import { defineWebIntegration } from "@openmapx/web-sdk";
import { Legend } from "./Legend";
import { MapLayer } from "./MapLayer";

export default defineWebIntegration({ mapLayer: MapLayer, legend: Legend });
```

## Unit tests

Outside the app every export except `defineWebIntegration` throws "@openmapx/web-sdk is provided by the OpenMapX web app; in tests call provideWebSdkHost() with <name>", naming the member, when it is used: a function or component when it is called or rendered, an object, list or string when a property is read or it is turned into a string. `defineWebIntegration` needs no host, so a module that calls it at top level loads in a test as it is. A test binds the members it needs; every other member keeps throwing, and each call replaces the previous one:

```ts
import { provideWebSdkHost } from "@openmapx/web-sdk/testing";

beforeEach(() => {
  provideWebSdkHost({
    useLocale: () => "de",
    useIntegrationId: () => "acme-parking",
  });
});

afterEach(() => provideWebSdkHost({}));
```

Modules that imported the package before the call see the new members too.

## Device functions

- `useDeviceCapabilities()` says whether the page runs inside the installed mobile app (`shell`) and which page APIs it may use.
- `useCurrentLocation()` answers from the browser or from the installed app's native fix, never from both.
- `useVoiceInput()` returns native voice input inside the installed app once the app answered its voice probe, and `null` everywhere else. In a browser, check `pageMicrophone` and use the page API.
- `useWakeLock(active)` holds the page's screen wake lock in a browser and does nothing inside the installed app.
- Notifications have no message to the installed app: `pageNotifications` is `false` there, and the SDK offers no notification function.

## Browser storage

`useIntegrationStorage()` keeps small string values under the integration's own `localStorage` keys, and `integrationDatabaseName(id)` names its one IndexedDB database. Both are per browser, not per account: every account that signs in to that browser shares them, and they are kept across sign-out, so do not keep one account's data in them. They are cleared when an account is deleted in that browser.

The deletion may run while the integration is still mounted. Close the IndexedDB connection when it receives `versionchange`; an open connection blocks the deletion:

```ts
// `integrationId` comes from `useIntegrationId()` in the calling component.
const request = indexedDB.open(integrationDatabaseName(integrationId), 1);
request.onsuccess = () => {
  const db = request.result;
  db.onversionchange = () => db.close();
};
```

## Assets and fonts

`useAssetUrl()` turns a path under the integration's `assets/` directory into the URL the instance serves it from.

On an instance with a separate API origin, fonts load only as data URLs.

## License

Apache-2.0
