# `__ID__`

OpenMapX map overlay extension with backend storage (`__SCHEMA__`), scheduled removal of items older than 30 days, and browser map layer, control, legend and panel slots.

Use a default import for CSS modules (`import styles from "./styles.module.css"`); class names are scoped by integration and file. Named and namespace CSS module imports are refused. Plain `.css` files and `:global` rules are page-global, so they can affect the entire OpenMapX page. Set the code licence in `manifest.json` and `extension.source.json` before publishing.

## Trust boundary

`scaffold overlay __ID__ --out ./extensions` creates `./extensions/__ID__/`. Use `--directory ./my-extension` for an exact target directory; it cannot be combined with `--out`. Existing directories are refused.

The generated `LICENSE` contains the MIT text declared by the manifest. Replace `[year] [copyright holder]` with your copyright year and holder. If you choose another code licence, replace the text and update `manifest.json` and `extension.source.json` together. Validation warns when a declared code licence has no LICENSE, LICENCE or COPYING file. Packaging warns for dependency notices without full licence text; obtain the upstream text and include it in the dependency or choose a dependency that ships it before distributing.

Backend code runs in the OpenMapX API process with that process's full access. Browser code runs in every visitor's browser and in the mobile app's web view with the page's full access. Declare every upstream source in `manifest.json` and keep UI copy in `messages/<locale>.json`.

## Install dependencies

Use Node.js 24.22.2 or newer. Once the CLI and SDK packages are published to npm:

```sh
npm install --ignore-scripts
```

Before publication, place the candidate tarballs in `tools/` and install them as development dependencies:

```sh
npm install --save-dev --ignore-scripts ./tools/extension-cli.tgz ./tools/extension-contracts.tgz ./tools/integration-sdk.tgz ./tools/web-sdk.tgz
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
npm run check-install
```

The packaged archive is written to `../__ID__.tar.gz`. Update `extension.source.json` with the release URL and SHA-256 checksum, then run `openmapx-ext bundle --input extension.source.json --out extension.json` to emit a store bundle manifest.

## Test in a development host

Follow the [external extension guide](https://docs.openmapx.org/developer/building-an-external-extension/#test-in-a-local-development-host) to install, reload, replace and remove `../__ID__.tar.gz` in a local OpenMapX development host.
