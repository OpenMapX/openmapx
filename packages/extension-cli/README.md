# @openmapx/extension-cli

Standalone Apache-2.0 CLI for scaffolding, linting, building, validating, packaging and bundling OpenMapX extensions. It shares its portable contracts with the host through `@openmapx/extension-contracts`.

Node.js 24 or newer is required. For a local build, [pack the CLI, contracts and SDK together](https://docs.openmapx.org/developer/building-an-external-extension/#create-a-weather-provider) and test the generated project.

## Install

Use the registry commands below only if your target version is available on npm.

```sh
npm install -g @openmapx/extension-cli
# or run without installing
npx @openmapx/extension-cli --help
```

## Command order

Authoring projects and their generated `.github/workflows/validate.yml` run checks in this order:

1. `npm run lint` (`openmapx-ext lint .`)
2. `npm run check-types` (`tsc --noEmit`)
3. `npm test` (`vitest run`)
4. `npm run build` (`openmapx-ext build .`)
5. `npm run validate` (`openmapx-ext validate .`)
6. `npm run package` (`openmapx-ext package . --out ../<id>.tar.gz`)
7. `npm run check-install` (`openmapx-ext check-install ../<id>.tar.gz`)

`validate` follows `build` because it applies the packager's checks, which require every bundle declared in `manifest.json` to exist.

## Commands

### scaffold provider, engine and overlay

Scaffold a complete extension repository for one of the three authoring shapes:

```sh
openmapx-ext scaffold provider my-weather --domain weather --out ./extensions
openmapx-ext scaffold engine my-router --out ./extensions
openmapx-ext scaffold provider my-search --domain geocoding --out ./extensions
openmapx-ext scaffold provider my-facts --domain knowledge --out ./extensions
openmapx-ext scaffold overlay my-overlay --out ./extensions
```

- **provider** (`--domain` required): backend bundle under `src/backend/` implementing a provider with a unit test. Choose weather for an HTTP adapter, geocoding for local search and place resolution, or knowledge for a fact about the same sample place.
- **engine** (`routing` domain): backend adapter under `src/backend/` paired with a companion service manifest at `service/service.json` (`requests.reachableByPlatform: true`).
- **overlay** (`map-overlay` domain): backend route and scheduled task under `src/backend/`, SQL migration under `migrations/0001_init.sql` for schema `ext_<id>`, browser slots (`mapLayer`, `mapControl`, `legend`, `panel`) under `src/web/`, and UI strings in `messages/en.json`.

`--out <dir>` names the parent directory and appends the id; `--directory <dir>` names the exact target directory instead. The two options cannot be combined, and `scaffold integration` accepts both as well.

Every shape generates `manifest.json`, `strings/en.json`, `extension.source.json`, `package.json`, `tsconfig.json`, `.gitignore`, `.github/workflows/validate.yml` and `README.md`. Ids are lowercase slugs of at most 48 characters that start with a letter. Third-party runtime libraries imported by extension code belong in `dependencies` so their licences are collected into `dist/licenses.json`; the OpenMapX SDKs and CLI belong in `devDependencies`.

### scaffold integration

Scaffold a minimal declarative integration directory without bundled code:

```sh
openmapx-ext scaffold integration my-integration --domain knowledge --out ./integrations
```

Creates `integrations/my-integration/` with `manifest.json`, `package.json`, localized strings, companion-response attribution examples and CI workflow.

### scaffold service

Scaffold a `service.json` for a new community service:

```sh
openmapx-ext scaffold service my-data-service --out ./services/my-data-service
```

Creates `service.json` with the id substituted and `"platform": "1.0"`, version `1.0.0` and `quality: "community"` declared. If your service owns a database schema, add `ownsSchema` yourself. Fill in the service definition, add the `sha256:` digest of the published image as `container.digest`, validate it as a community service, then reference it from an extension bundle. Scaffolding does not install or register the service in a running host.

### lint

Lint an extension's source for direct HTTP calls, direct cache writes and deprecated SDK API use:

```sh
openmapx-ext lint .
openmapx-ext lint . --backend-entry src/backend/index.ts --strict
```

- Checks the backend module graph for raw `fetch`, direct HTTP library imports, credentialed `fetchJson`, null-island defaults (`provider-http`), and direct `cache.set` calls outside `captureCacheWriter` / `withCache` (`cache-write`).
- Checks TypeScript and JSX source files under `src/` for deprecated SDK imports and member references (`deprecated-api`, warnings by default or errors with `--strict`). An installed SDK missing its API report also triggers a warning or an error with `--strict`. With no backend entry, only SDK deprecation checks apply.
- Documented exceptions live in `openmapx-lint.json` at the project root, keyed by `providerHttp` (`raw-fetch`, `credentialed-fetch-json`, `null-island`) and `cacheWrites`, each with a positive integer `count` and a non-empty `reason`. Stale or mismatched exception counts fail the lint run.

### build

Build the backend and browser bundles declared in `manifest.json`:

```sh
openmapx-ext build .
openmapx-ext build . --backend-entry src/backend/index.ts --web-entry src/web/index.tsx --no-minify --sourcemap
```

- Backend (`dist/backend/index.mjs`): single Node 24 ESM bundle keeping `@openmapx/integration-sdk`, `zod` and Node built-ins external, checking `export function setup`, syntax, size limits, native add-ons and declared production dependencies.
- Web (`dist/web/index.mjs`): single browser ES2022 ESM bundle reading shared host libraries (`react`, `react-dom`, `maplibre-gl`, `@mui/material/*`, `@emotion/*`, `@tanstack/react-query`, `@openmapx/web-sdk`) from `globalThis.__openmapxShared`, embedding CSS and locally scoped CSS modules, inlining supported assets as data URLs, and checking for a default slot map export, private copies of shared libraries, size limits and declared production dependencies.
- With `--sourcemap`, external `.map` files are written beside each bundle (`dist/backend/index.mjs.map`, `dist/web/index.mjs.map`); `validate` and `package` ignore them and never include them in the archive.

### validate

Preflight an integration directory, including the packager's bundle, migration, message-file and referenced-asset checks:

```sh
openmapx-ext validate ./extensions/my-weather
```

Other authoring inputs have explicit kinds:

```sh
openmapx-ext validate ./service/service.json --kind service
openmapx-ext validate ./extension.json --kind extension
openmapx-ext validate ./contributors.json --kind contributors
```

Contributor input is an array of canonical captured receipts, including an explicit `[]` when no external credit is owed. Service validation always uses community provenance and prints the grants an administrator approves when installing it (for example `Grants an admin must approve: reachable-by-platform` or `Grants an admin must approve: none`). `bindMounts` and host paths that reach the Docker daemon, `/run`, `/proc`, `/sys` or `/dev` are refused, and so is an image without a `container.digest`. Service and extension validation also check compatibility with this CLI's extension protocol version.

Invalid input exits non-zero with diagnostics. These checks do not prove download access, host configuration, runtime readiness or trust. The installing host still applies its own checks.

### package

Package an integration into a deterministic `.tar.gz` artifact:

```sh
openmapx-ext package ./extensions/my-weather --out my-weather.tar.gz
openmapx-ext package ./extensions/my-weather --out my-weather.tar.gz --dry-run
```

#### Archive layout

`package` collects only the allowlisted runtime files and excludes authoring sources (`src/`), `node_modules/`, tests, CI workflows, READMEs and source maps:

- `manifest.json`
- `openmapx-artifact.json` (generated in memory)
- `dist/backend/index.mjs` (when `backend.entry` is declared)
- `dist/web/index.mjs` (when `frontend.entry` is declared)
- `dist/licenses.json` (generated in memory when production dependencies are present)
- `migrations/<NNNN>_<name>.sql` (when `database.migrations: true` is declared)
- `messages/<locale>.json` (browser UI translations)
- `strings/<locale>.json` (manifest metadata translations)
- `assets/**` (static assets such as `dataSources[].logoAsset` and `layerSelector.preview`)
- legal files (`LICENSE`, `NOTICE`, etc.)

The packager rejects undeclared or missing bundles, unexpected files below `dist/web/` (other than the ignored local `dist/web/index.mjs.map` in a source tree), malformed message files, missing or linked `dataSources[].logoAsset` files, asset paths longer than 512 characters, and the retired `dist/frontend/index.js`.

### check-install

Run the host's static installation checks against a packaged archive:

```sh
openmapx-ext check-install ../my-weather.tar.gz
```

The CLI bundles the host's archive installer, installed-directory validator and backend import scanner. It installs into a fresh temporary store, prints a result for each step, removes the store afterwards and exits non-zero at the refused step. The archive is unchanged and no extension code is imported or executed.

These are the host contracts bundled with this CLI version. The command does not activate services, run migrations or setup, check the target host's existing ids, grants or bindings, or replace administrator review. Use a CLI matching the intended host and still test in a disposable host.

### bundle

Create an `extension.json` that pins integration artifacts and companion service repositories into one installable extension:

```sh
openmapx-ext bundle \
  --id my-extension --name "My extension" --version 1.0.0 --platform 1.0 \
  --service "https://github.com/example/service,v1.0.0,my-service" \
  --integration "https://example.com/my-integration.tar.gz,<sha256>,my-integration" \
  --out extension.json
```

`--service` and `--integration` are repeatable. Their values are respectively `repository,ref,serviceId` and `artifactUrl,sha256,integrationId`. `--version` must be a semantic version; `--platform` defaults to this CLI's extension protocol. Optional bundle metadata includes `--description`, `--license`, and `--homepage`.

An integration artifact can carry backend code, which runs in the OpenMapX API process with its full access, and browser code, one bundled file that runs in every visitor's browser and in the mobile app's web view with the page's full access. Behavior that needs its own process belongs in a companion service.

For bundles with configuration forwarding, author the complete document and validate it before writing the output:

```sh
openmapx-ext bundle --input extension.source.json --out extension.json
openmapx-ext validate extension.json --kind extension
```

`--input` accepts the full shared extension manifest, including `config`. It cannot be combined with component or metadata flags. Invalid input leaves the output untouched.

`config` entries are the extension's settings: each value is entered in the operator's install review, or generated once by the host when the entry is `secret` and `generated`, and reaches every service key, integration key or platform capability its `targets` name. `validate --kind extension` applies the manifest's own rules (key grammar, target forms, one entry per component key and per capability, `generated` only with `secret`, no default on a secret); the installing host also checks each entry against the fields of the inspected components. See [Extension settings](https://docs.openmapx.org/developer/building-an-external-extension/#extension-settings-config) and, for a service that provides `road-conditions-feed` to the platform, [Providing a capability to the platform](https://docs.openmapx.org/developer/service-manifest/#providing-a-capability-to-the-platform).

Use the [local development host walkthrough](https://docs.openmapx.org/developer/building-an-external-extension/#test-in-a-local-development-host) to install, reload, replace and remove packaged artifacts.

The npm package version, extension version and minimum extension protocol are independent. Protocol requirements use `major.minor`, with the same major and a host minor at least as high as the requirement. Legacy range strings such as `>=1.0.0` must be written as `1.0` for this protocol contract.
