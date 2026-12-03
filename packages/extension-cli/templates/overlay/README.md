# `__ID__`

OpenMapX map overlay extension with backend storage (`__SCHEMA__`), scheduled refresh, and browser map layer, legend and panel slots.

Use a default import for CSS modules (`import styles from "./styles.module.css"`); class names are scoped by integration and file. Named and namespace CSS module imports are refused. Plain `.css` files and `:global` rules are page-global, so they can affect the entire OpenMapX page. Set the code licence in `manifest.json` and `extension.source.json` before publishing.

## Trust boundary

Backend code runs in the OpenMapX API process with that process's full access. Browser code runs in every visitor's browser and in the mobile app's web view with the page's full access. Declare every upstream source in `manifest.json` and keep UI copy in `messages/<locale>.json`.

## Install dependencies

Use Node.js 24.22.2 or newer. Once the CLI and SDK packages are published to npm:

```sh
npm install --ignore-scripts
```

Before publication, place the candidate tarballs in `tools/` and install them as development dependencies:

```sh
npm install --save-dev --ignore-scripts ./tools/extension-cli.tgz ./tools/integration-sdk.tgz ./tools/web-sdk.tgz
```

Any third-party runtime library that your code imports must be listed in `dependencies` (not `devDependencies`) so `openmapx-ext package` records its licence in `dist/licenses.json`. The OpenMapX SDKs, shared host libraries and build tools belong in `devDependencies`.

## Build and verify

Run the checks in the same order as `.github/workflows/validate.yml`:

```sh
npm run lint
npm run check-types
npm test
npm run build
npm run validate
npm run package
```

The packaged archive is written to `../__ID__.tar.gz`. Update `extension.source.json` with the release URL and SHA-256 checksum, then run `openmapx-ext bundle --input extension.source.json --out extension.json` to emit a store bundle manifest.

## Test in a development host

Follow the [external extension guide](https://docs.openmapx.org/developer/building-an-external-extension/#test-in-a-local-development-host) to install, reload, replace and remove `../__ID__.tar.gz` in a local OpenMapX development host.
