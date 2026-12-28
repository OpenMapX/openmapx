# `__ID__`

OpenMapX engine-adapter extension for the `__DOMAIN__` domain, paired with the companion service in `service/service.json`.

The adapter sends waypoint coordinates to the companion service's `/route` endpoint through `ctx.http`; it does not download routing data itself. Replace the example image and protocol with your engine. Replace the example dataset and privacy URLs, provider country and unknown data licence with the actual dataset supplier's reviewed metadata, and keep the returned provider ID, `manifest.json` source ID and `strings/en.json` disclosure key aligned. Set the code licence in `manifest.json` and `extension.source.json` before publishing.

## Trust boundary

`scaffold engine __ID__ --out ./extensions` creates `./extensions/__ID__/`. Use `--directory ./my-extension` for an exact target directory; it cannot be combined with `--out`. Existing directories are refused.

The generated `LICENSE` contains the MIT text declared by the manifest. Replace `[year] [copyright holder]` with your copyright year and holder. If you choose another code licence, replace the text and update `manifest.json` and `extension.source.json` together. Validation warns when a declared code licence has no LICENSE, LICENCE or COPYING file. Packaging warns for dependency notices without full licence text; obtain the upstream text and include it in the dependency or choose a dependency that ships it before distributing.

Backend code runs in the OpenMapX API process with that process's full access. The companion service runs in its own container and requests `reachableByPlatform: true` so the OpenMapX API can reach it over the internal network.

## Install dependencies

Use Node.js 26.15.1 or newer. Once the CLI and SDK packages are published to npm:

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

The companion service needs a published image that everyone can pull. Set `container.image` and `container.tag` in `service/service.json` to it, print its digest and add it as `container.digest`:

```sh
docker buildx imagetools inspect ghcr.io/your-org/__ID__-engine:1.0.0
```

Then validate the service manifest. Without the digest, validation fails and no host installs the service.

```sh
npx openmapx-ext validate service/service.json --kind service
```

The packaged archive is written to `../__ID__.tar.gz`. Update `extension.source.json` with the release URL, artifact SHA-256 checksum and service repository ref, then run `openmapx-ext bundle --input extension.source.json --out extension.json` to emit a store bundle manifest.

## Test in a development host

Follow the [external extension guide](https://docs.openmapx.org/developer/building-an-external-extension/#test-in-a-local-development-host) to install, reload, replace and remove `../__ID__.tar.gz` and its companion service in a local OpenMapX development host.
