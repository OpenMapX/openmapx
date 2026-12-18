# `__ID__`

OpenMapX provider extension for the `__DOMAIN__` domain.

The geocoding and knowledge examples use the same fictional Sample Observatory in Berlin. Select the geocoder first in Admin, search for Sample Observatory and open it to see the knowledge provider’s telescope fact. Both use local data. Replace the sample with your own records and declare any external sources and their disclosures.

The weather adapter calls the illustrative `https://api.example.com/v1/weather` endpoint through `ctx.http`. The `endpoint` setting is declared in `manifest.json`. Replace the endpoint, payload mapper, example source and privacy URLs, provider country and unknown data licence with your supplier's reviewed metadata before using it. Keep the returned source ID, `manifest.json` data source and `strings/en.json` disclosure keys aligned. Set the code licence in `manifest.json` and `extension.source.json` before publishing.

## Trust boundary

`scaffold provider __ID__ --domain __DOMAIN__ --out ./extensions` creates `./extensions/__ID__/`. Use `--directory ./my-extension` for an exact target directory; it cannot be combined with `--out`. Existing directories are refused.

The generated `LICENSE` contains the MIT text declared by the manifest. Replace `[year] [copyright holder]` with your copyright year and holder. If you choose another code licence, replace the text and update `manifest.json` and `extension.source.json` together. Validation warns when a declared code licence has no LICENSE, LICENCE or COPYING file. Packaging warns for dependency notices without full licence text; obtain the upstream text and include it in the dependency or choose a dependency that ships it before distributing.

Backend code runs in the OpenMapX API process with that process's full access. Keep credentials in host-managed configuration, use `ctx.http` for upstream requests, and declare every upstream source in `manifest.json`.

`ctx.http` checks configured destinations and every redirect, rejects non-public addresses and pins DNS to the socket. The `endpoint` setting must name a public host; a private engine must be an enabled, declared and resolved service delivered by the same extension package, with ownership recorded by the host. Core services and other packages' services receive no exemption. A destination refusal carries `code: "HTTP_DESTINATION_REFUSED"`.

## Install dependencies

Use Node.js 24.22.2 or newer. Once the CLI and SDK packages are published to npm:

```sh
npm install --ignore-scripts
```

Before publication, place the candidate tarballs in `tools/` and install them as development dependencies:

```sh
npm install --save-dev --ignore-scripts ./tools/extension-cli.tgz ./tools/extension-contracts.tgz ./tools/integration-sdk.tgz
```

Any third-party runtime library that your code imports must be listed in `dependencies` (not `devDependencies`) so `openmapx-ext package` records its licence in `dist/licenses.json`. The OpenMapX SDKs and build tools are external to the bundle and belong in `devDependencies`.

## Build and verify

Run the checks in the same order as `.github/workflows/validate.yml`:

```sh
npm run lint
npm run check-types
npm test
npm run build
npm run validate
npm run package
npm run check-install
```

The packaged archive is written to `../__ID__.tar.gz`. Update `extension.source.json` with the release URL and SHA-256 checksum, then run `openmapx-ext bundle --input extension.source.json --out extension.json` to emit a store bundle manifest.

## Test in a development host

Follow the [external extension guide](https://docs.openmapx.org/developer/building-an-external-extension/#test-in-a-local-development-host) to install, reload, replace and remove `../__ID__.tar.gz` in a local OpenMapX development host.
