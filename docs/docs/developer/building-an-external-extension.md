---
title: Building an external extension
description: "Scaffold, validate and package a declarative integration and companion service outside the OpenMapX repository."
sidebar_position: 6
---

# Building an external extension

Use this guide to publish an integration artifact, a containerized service, or
an extension bundle containing both from your own repository. An installed
integration can ship a bundled backend that runs in the API process with the
same access as a built-in integration. It can also ship browser code, one
prebuilt bundle that the web app loads and runs in every visitor's browser (see
[Presentation code](#presentation-code)).

The examples use a hypothetical `conditions` integration and `conditions-ingest`
service. OpenConditions illustrates the service/adapter boundary: its service
runs separately, while the reviewed built-in `openconditions` integration reads
it using `OPENCONDITIONS_URL`. Installing arbitrary service metadata does not
create that bridge.

For in-tree TypeScript development, use [Writing an integration](./writing-an-integration.md).

Before starting, prepare:

- Node matching the CLI's engine requirement (currently Node 24 or later).
- An independent authoring directory and the matching standalone CLI version.
- A disposable OpenMapX host for installation testing, with separate Docker
  ports and data from any existing deployment.
- A documented host adapter or protocol if the service must expose data to the app.

## Overview

An **external extension** is one or both of:

- An **integration**: a manifest plus optional assets. Community artifacts
  contain metadata, localized strings, assets and optionally a backend bundle;
  presentation scripts are rejected.
- A **companion service**: a separately containerized daemon described by a
  `service.json`, managed by the OpenMapX compose renderer, and registered in the
  host's service registry. Services do their own Postgres schema migrations and
  supply data that integrations consume.

The two dependency directions to keep in mind:

1. **OpenMapX → your integration**: the API discovers its manifest, serves its
   approved assets and imports its declared backend bundle into its own process.
2. **You → OpenMapX tooling**: use `@openmapx/extension-cli` to scaffold,
   validate, package, and assemble the component manifest. Runtime code
   stays in the service container.

The standalone CLI and `@openmapx/extension-contracts` are Apache-2.0 authoring
tools. Use a published version that is available in your registry, or build an
exact candidate tarball from the host checkout. Package version fields alone do
not establish publication or compatibility with a deployed host.

## Set up your repo

### Keep the integration artifact declarative

An installable integration artifact needs no runtime SDK. It contains a
manifest, localized strings, and optional safe static assets such as an SVG
preview. It can also ship browser code, one prebuilt bundle that the web app
loads and runs in every visitor's browser (see [Presentation
code](#presentation-code)). Put other executable behavior in the companion
service described below.

### Scaffold an integration

Install the standalone CLI:

```sh
npm install -g @openmapx/extension-cli
# or run without installing
npx @openmapx/extension-cli --help
```

During local qualification, build and install the candidate instead:

```sh
# In the OpenMapX checkout:
pnpm --filter @openmapx/extension-cli pack --out /tmp/extension-cli.tgz
# In your independent authoring project:
npm install -g /tmp/extension-cli.tgz
```

Then scaffold the integration directory:

```sh
openmapx-ext scaffold integration conditions --domain knowledge --out ./integrations
```

The id must be a lowercase slug of at most 48 characters that starts with a letter.
This creates `integrations/conditions/` with `manifest.json` (declaring
`"platform": "1.0"` and version `1.0.0`), a `package.json` named
`openmapx-integration-<id>` outside the project's npm scope, and
`strings/en.json`, a `CONTRIBUTOR-CONTRACT.md` authoring note, and a
`companion-response.example.json` response example, with `__ID__` and `__DOMAIN__`
tokens substituted throughout. The response example is for your companion
service; it is not a manifest field or an automatically consumed host protocol.
Authoring notes/examples are excluded from the packaged artifact's allowlist. The generated package has no OpenMapX workspace dependencies. Install the published development dependency with `npm install`, or install the exact candidate tarball in that generated directory during local qualification. Its `npm run validate` and `npm run package` scripts use the standalone CLI. Installed development dependencies remain outside the declarative artifact.

The scaffold also includes a project README and `.github/workflows/validate.yml`. For a standalone integration repository, make the generated directory the repository root. If you keep it under `integrations/` in a companion-service repository, use the [nested repository instructions](#add-author-ci) below.

### Add author CI

First create and commit a lockfile from the generated directory:

```sh
# After the matching CLI version is published:
npm install --ignore-scripts
```

For an unpublished candidate, use a repository-relative tarball instead:

```sh
mkdir -p tools
cp /tmp/extension-cli.tgz tools/extension-cli.tgz
npm install --save-dev --ignore-scripts ./tools/extension-cli.tgz
```

Commit `package.json`, `package-lock.json` and, for the candidate path, `tools/extension-cli.tgz`. Ignore `node_modules/`. The candidate stays in the authoring repository and is excluded from the integration artifact. Once a CLI release is available, replace the file dependency with the chosen published version, refresh the lockfile and remove the candidate tarball.

The generated workflow uses read-only repository permissions and pinned actions. On pull requests and pushes to `main`, it runs:

```sh
npm ci --ignore-scripts
npm run validate
npm run package
```

It uploads the resulting `../<integration-id>.tar.gz` as a seven-day Actions artifact for inspection. It does not publish a release, install an extension or use deployment credentials. A successful run proves authoring preflight and packaging, not host readiness. Test companion-service code in its own CI as well.

The workflow expects the integration at the repository root. For a nested layout, move it to the repository's root `.github/workflows/`, set `jobs.validate.defaults.run.working-directory` to the integration directory, and adjust the upload step's `path` relative to the repository root. For example, `integrations/conditions` produces `integrations/conditions.tar.gz`. Change the `main` branch filter if your repository uses another name. Enable the workflow only after its lockfile and any referenced candidate tarball are committed.

GitHub discovers workflows only in the repository's root `.github/workflows/`; run-step defaults do not change action inputs. See [GitHub's workflow syntax](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax) and [npm's clean-install requirements](https://docs.npmjs.com/cli/v11/commands/npm-ci/) when adapting this recipe.

## Write the integration metadata

Describe the feature, data flows, attribution, configuration keys, and companion
service requirements in `manifest.json`. Do not add `index.ts`, `index.js`,
`map-layer.tsx`, `legend.tsx`, `panel.tsx`, or `dist` runtime
bundles: packaging and installation reject them until an appropriate isolation
boundary exists.

### Validate the manifest

Integration settings are described by `configSchema` using the host's [restricted configuration schema](./integration-system.md#config-schema). Validation, packaging and installation share that rule. In particular, `pattern` accepts 1–128 characters of valid Unicode regular expression syntax but no backslash, parentheses, braces or alternation (`|`). Write a literal dot as `[.]`: use `^https://www[.]ndbc[.]noaa[.]gov/` instead of escaping the dots. Diagnostics name the rejected field.

At any point:

```sh
openmapx-ext validate ./integrations/conditions
```

This checks the manifest and the same declarative-code and asset rules used by packaging, without writing an archive. Other inputs use `--kind service`, `--kind extension` or `--kind contributors` with a JSON file. Service checks always use community policy; contributor files contain canonical receipt arrays. Extension checks validate component references and the minimum protocol version. Invalid input exits non-zero with diagnostics.

The shared `@openmapx/extension-contracts` package supplies types, semantic validators and structural JSON Schemas for these inputs. The schemas describe community manifests and are identified by the extension protocol, not the package version: `https://openmapx.org/schemas/extension-contracts/1.0/<integration|service|extension|artifact>.json`. Editor schemas supplement the runtime validators; they do not certify download access, installation authority or running-service readiness.

## Preserve companion-service contributor receipts

An existing versioned host protocol or a reviewed built-in adapter must expose
your service's data. Contributor metadata does not register a provider, create a
route, or authorize frontend code. Use the same portable [captured contributor
contract](./integration-system.md#captured-contributor-contract) as built-ins;
your service may emit this JSON without depending on an OpenMapX runtime SDK:

```json
{
  "id": "observation-1",
  "name": "Station reading",
  "value": 12,
  "contributors": [
    {
      "sourceId": "conditions-observations",
      "name": "Observation publisher",
      "licensing": {
        "version": 1,
        "bindings": [
          {
            "scope": "data",
            "subject": "Station readings",
            "license": { "kind": "spdx", "expression": "CC-BY-4.0" }
          }
        ]
      },
      "attributionText": "Required dataset notice"
    }
  ],
  "fieldContributors": {
    "name": [],
    "value": [
      {
        "sourceId": "conditions-observations",
        "name": "Observation publisher",
        "licensing": {
          "version": 1,
          "bindings": [
            {
              "scope": "data",
              "subject": "Station readings",
              "license": { "kind": "spdx", "expression": "CC-BY-4.0" }
            }
          ]
        },
        "attributionText": "Required dataset notice"
      }
    ]
  }
}
```

Use stable source IDs declared in source/privacy metadata and localized
disclosures; fill in the actual publisher, rights and required wording. `[]`
explicitly means this record/field has no externally owed credit; omit the field
only when captured provenance is unavailable. Never send `[]` merely
because exact provenance has not yet been implemented. Missing identities stay
unknown rather than borrowing every configured feed. Preserve each distinct
mandatory notice, including notices attached to an explicit canonical parent
source. `publisher` is optional `{ "name": "...", "url": "..." }`; homepage,
retrieval time and notes are optional strings. `licensing` uses the validated
[shared licence metadata contract](./licensing.md), including captured custom
definitions in your extension namespace. Flat display-label fields are unsupported.

Capture metadata before upstream acquisition and retain it in service caches,
validation, copies, DTOs and responses. Each row/cell/feature owns its actual
source; a mixed collection's overall source list cannot establish a cell's
supplier. Field maps preserve complete container/child ownership, including
empty child overrides. Views project only actual displayed fields/items and
geometry channels. A rights/audit dependency list may include other inputs and
must remain separate from selected display lineage.

For GeoJSON/MVT, serialize the canonical receipt as JSON text in
`properties._mapAttributions`; preserve field-specific metadata required by the
reviewed adapter. The trusted host uses shared validation/copy helpers and the
same geometry/raster visibility machinery. Malformed arrays fail validation;
canonical `[]` remains authoritative; missing exact evidence cannot trigger
whole-domain or toggle fallback. The host sanitizes required HTML and validates
links during rendering. Receipt validation alone never makes arbitrary HTML
safe. Callbacks, code, rendering certificates and host capabilities are not
valid contributor payload fields and must not execute.

Conformance tests should exercise the service's real retained/pruned results,
malformed metadata, explicit empty receipts, field/container ownership and
required notices. Keep per-file Commons author/license/file-page identity when
serving photographs; generic Wikimedia source metadata cannot recover those
requirements. Test the reviewed host adapter as well: a source manifest's
presence or a companion service's health is not proof that its data was shown.

## Presentation code

An artifact can ship one prebuilt browser module, `dist/web/index.mjs`, declared
as `frontend.entry` with a `webPlatform`, and `messages/<locale>.json`.
Unbundled `map-layer.tsx`, legend and panel source is never packaged. The module
runs as a same-origin script with access to browser storage, the page DOM and
cookie-authenticated API calls; CSP does not contain code the application
deliberately loads, so operators install it only when they trust it.

## Package and install the integration

### Package the artifact

From your repo root, package the declarative integration:

```sh
openmapx-ext package ./integrations/conditions --out conditions.tar.gz
```

This validates the source's declared bundles and message files, generates
artifact metadata, and creates the archive.

#### What the archive contains

Packaging copies an explicit allowlist into a fresh staging area: it never
archives your source directory. Anything not on this list simply is not
collected, so a stray `.env`, key, or scratch file next to a declared file
cannot reach a release:

| Included                                                                          | Limit                           |
| --------------------------------------------------------------------------------- | ------------------------------- |
| `manifest.json` (after schema validation)                                         | 128 KiB                         |
| `openmapx-artifact.json` (generated)                                              | :                               |
| `dist/licenses.json` (generated when dependency notices are found)                | :                               |
| `strings/<locale>.json` matching `[a-z0-9-]{2,35}`                                | 100 files, 256 KiB each         |
| The exact manifest-referenced SVG preview                                         | 64 KiB                          |
| `LICENSE`, `LICENCE`, `COPYING` or `NOTICE`, optionally `.md` or `.txt`, any case | 1 MiB each                      |
| `dist/web/index.mjs`, when the manifest declares `frontend.entry`                 | 16 MiB                          |
| `messages/<locale>.json` matching `[a-z0-9-]{2,35}`                               | 100 files, 256 KiB each         |
| Files below `assets/`, each name matching `[A-Za-z0-9][A-Za-z0-9._-]{0,99}`       | 512 files, 8 MiB each, 8 levels |

Everything else is excluded: source and tests, source maps, `package.json`,
lockfiles, dotfiles and `.env*`, VCS data, `node_modules/`, caches, files below
`assets/` whose names the archive layout does not admit, symlinks, hard links,
sockets, and devices.

Two directories are refused rather than filtered, so a bundle that needs a file
packaging would leave behind fails when you package it, not in visitors'
browsers. Any file or directory below `dist/web/` other than `index.mjs` (a code
chunk, a source map, a second entry) stops packaging and installation: the
browser code must be one bundled file. Below `messages/`, hidden files such as
`.DS_Store` are left out, and any other file not named `<locale>.json` stops
packaging.

Packaging never writes into your source tree, and two builds from the same
source and resolved dependency-notice inputs produce byte-identical archives.

Preview the exact contents before publishing:

```sh
openmapx-ext package ./integrations/conditions --out conditions.tar.gz --dry-run
```

`--dry-run` prints each included relative path with its size and the total byte
count, and writes nothing. If the manifest references a file outside the
contract, packaging fails naming that relative path instead of producing an
archive.

#### Service repositories

The operations agent clones an extension's service repository under fixed
budgets: HTTPS only, on the allowlisted hosts, with no credentials, query
string, or fragment in the URL. Each clone is shallow and bounded to 120
seconds, 25,000 entries, 512 MiB total, 64 MiB per file, and 512 bytes per path;
symlinks, submodules and special files are rejected rather than followed. Only
the canonical credential-free URL and the exact resolved commit are recorded.

The agent reads `service.json` files up to four directory levels deep, skipping
dot-directories and dependency folders such as `node_modules`; a directory with
a `service.json` is one service, and nothing below it is searched. A
repository must provide at least one service, each with a unique id that no
built-in or other installed service already uses. The manifests of all installed
community services together may not exceed 768 KiB.

Every community manifest (integration `manifest.json`, `service.json` and
`extension.json`) must declare the extension protocol it is written for in
`platform` and its own release in `version`, a [semantic version](https://semver.org/)
such as `1.0.0`. `quality` is `community` or absent; a third-party manifest cannot
call itself `built-in`, and "verified" is a store tier the host assigns, never a
manifest label:

```json
{
  "version": "1.0.0",
  "platform": "1.0",
  "quality": "community"
}
```

Community manifests are strict at the top level: a key the schema does not name,
such as a misspelt `platfrom`, fails validation instead of being dropped.
Extension, service and integration ids are lowercase slugs of at most 48
characters, `^[a-z0-9]+(-[a-z0-9]+)*$`, so `openmapx-<service-id>` fits one DNS
label. A capability or data type that is not one of the host's well-known names
must be namespaced as `<vendor>/<name>` (for example `acme/routing-engine`); any
other name is a validation error.

The host requires the same extension-protocol major and a host minor at least as high as the declared requirement. Product versions, npm package versions, protocol versions and archive schema versions are separate identities. Protocol `1.0` does not imply a supported OpenMapX product release. An `extension.json` may also declare `webPlatform` when the extension requires a minimum browser protocol version; the host compares both `platform` and `webPlatform` at install and on upgrades alongside each component's requirements.

#### Protocol versions and upgrades

When a new OpenMapX release stops providing the `platform` or `webPlatform` version that an extension, companion service, or integration declares, the host names that extension in the update check before the upgrade and disables the installed copy automatically after the upgrade (without deleting its data). It stays disabled until you publish a version that declares the new protocol and the operator updates it.

An `extension.json` may also carry a `changelog` field: an HTTPS URL without credentials and at most 2,048 characters pointing to release notes. A manifest with an invalid `changelog` fails validation (unlike a catalogue entry's `changelog`, which is simply dropped when it is not HTTPS).

### Install through the Extensions store or the CLI

Publish the `.tar.gz` at an HTTPS URL (a GitHub release works well). For a
standalone integration the quickest dev/manual path is the CLI installer:

```sh
pnpm openmapx integrations install \
  https://github.com/<owner>/<repo>/releases/download/v1.0.0/conditions.tar.gz \
  --artifact --sha256 <hash>
```

The operations agent downloads the artifact, verifies the mandatory checksum,
extracts it into a staging area, rejects runtime entry points and links,
validates the manifest and artifact contract, and atomically swaps the result
into `conditions/` in its integration store
(`infra/docker/state/ops-agent/custom-integrations/`), recording the SHA-256 of
every file. The bundled files persist there across upgrades until you remove the
integration. The agent loads only integrations it installed this way, so copy
files into the store by hand and they are ignored.

For distribution, wrap the artifact in an [`extension.json`](#bundle-it-as-an-extension)
so an operator installs it from the **Extensions** store (or
`pnpm openmapx ext install <extension.json-url> --confirmation <fingerprint>`): that's the recommended path,
and it's required once your extension also ships a companion service. The operator
CLI previews before queuing an install. First inspect
`pnpm openmapx ext preview <extension.json-url>` and deliberately pass its exact
fingerprint with `--confirmation <fingerprint>`, and each required setting with
`--set <key>=<value>` or `--set-file <key>=<path>`. See the
[operator confirmation workflow](../administration/community-extensions.md) for
snapshot changes, request limits and queued-job handling.

### Reload the API

Backend JavaScript runs in the API process, which is a privileged control plane,
not a sandbox. After a manual CLI install, restart the API so the new
manifest is discovered (the Extensions store performs a transactional reload):

```sh
pnpm openmapx services restart api
```

## Test in a local development host

Keep the authoring project outside the host checkout. Use a separate OpenMapX checkout and a Docker environment reserved for this test; another checkout alone does not isolate Docker ports or volumes. Record the host commit, CLI version and artifact SHA-256 with your test results so the same inputs can be tested again.

### Start a host for metadata and configuration testing

Follow [Development setup](./development-setup.md) for the host prerequisites and environment files. In a fresh checkout:

```sh
git clone https://github.com/OpenMapX/openmapx.git openmapx-extension-host
cd openmapx-extension-host
git rev-parse HEAD
pnpm install --frozen-lockfile
cp infra/docker/.env.example infra/docker/.env
cp apps/api/.env.example apps/api/.env
cp apps/web/.env.example apps/web/.env.local
```

Use the Node and pnpm versions pinned by that checkout. Set fresh `POSTGRES_PASSWORD` and `BETTER_AUTH_SECRET` values in `infra/docker/.env`; the CLI checks deployment secrets even when rendering the dev preset. Keep `apps/api/.env`'s `DATABASE_URL` and `DATABASE_PASSWORD_FILE` from the example, which connect as the API's own database role with the password the CLI renders, set its `BETTER_AUTH_SECRET`, and retain the generated Redis password-file wiring described in Development setup. Do not use example passwords or point this host at an existing deployment's database.

Start the disposable database/cache and initialize the development schema:

```sh
pnpm openmapx services start --preset dev
pnpm --filter @openmapx/api db:push
```

Run the API and web app in separate terminals from the host checkout:

```sh
pnpm --filter @openmapx/api dev
```

```sh
pnpm --filter @openmapx/web dev
```

Open `http://localhost:3000` and register a test account. From the host checkout, bootstrap the [first administrator](../administration/users-and-access.md#the-first-admin); if SMTP is not configured, the verification command lets that local account sign in:

```sh
pnpm openmapx users verify your-test-email@example.org
pnpm openmapx users promote your-test-email@example.org
```

Sign out and back in after promotion. Keep `OPENMAPX_CUSTOM_INTEGRATIONS_DIR` unset for this recipe so the host-run API reads the operations agent's integration store, `infra/docker/state/ops-agent/custom-integrations/`, where the installer puts the integration.

### Install and repeat the authoring loop

In the independent authoring project, validate and package your integration:

```sh
npm run validate
npm run package
```

Compute the artifact digest with a portable Node command:

```sh
node --input-type=module -e 'import {readFileSync} from "node:fs"; import {createHash} from "node:crypto"; console.log(createHash("sha256").update(readFileSync(process.argv[1])).digest("hex"))' /absolute/path/conditions.tar.gz
```

From the host checkout, install that exact artifact and inspect the installed version:

```sh
pnpm openmapx integrations install /absolute/path/conditions.tar.gz --artifact --sha256 <digest>
pnpm openmapx integrations list
```

Restart the host-run API process manually; the Docker `services restart api` command does not restart a process launched by `pnpm dev`. Reload the browser and check the integration's metadata, configuration, disclosures and declared static assets under **Admin → Integrations**. Update the authoring source, package again, reinstall the new artifact and repeat the restart. This is a copy/install loop, not a live symlink to the source directory.

Keep a previous artifact and digest to test rollback by reinstalling those exact bytes. To remove the test integration, run `pnpm openmapx integrations remove <integration-id>` from the host checkout, then restart the host-run API again. Stop the disposable infrastructure with `pnpm openmapx services stop --preset dev` when finished; that command retains its data.

### Test companion services and complete bundles

The dev preset runs only the database and cache. It does not qualify Docker service installation, configuration forwarding, readiness, updates or recovery. For those checks, use a separate full stack from [Getting started](../install/getting-started.md), the complete `extension.json` input described below, and the supported host protocol or reviewed adapter that consumes the service's data.

Validate service and bundle documents before installing them:

```sh
openmapx-ext validate ./services/conditions-ingest/service.json --kind service
openmapx-ext bundle --input extension.source.json --out extension.json
openmapx-ext validate extension.json --kind extension
```

Sign in as an administrator on that disposable full stack, open **Admin → Extensions → Install from URL**, and enter the controlled HTTPS URL of your `extension.json`. Review and confirm the community extension preview. From the stack's checkout, `pnpm openmapx ext preview <url> --session-file <file>` followed by `pnpm openmapx ext install <url> --confirmation <fingerprint> --session-file <file>` does the same as that administrator, with the session cookie in a private file (see the [CLI reference](./cli-reference.md)).

Verify configuration forwarding, actual service readiness and displayed data, required attribution, reinstall/update behavior, and recovery from an intentionally failing candidate. A manifest-only integration does not register a provider or introduce executable UI. Passing author CI or showing a healthy manifest does not establish those runtime results.

## Add a companion service

An integration that needs its own database, daemon, or ingest loop ships a
**companion service**: a separately containerized process the compose renderer
manages alongside the rest of the stack.

### Scaffold the service

```sh
openmapx-ext scaffold service conditions-ingest --out ./services/conditions-ingest
```

This creates `services/conditions-ingest/service.json` with the `id` substituted,
ready to fill in. Replace the image, health port, schema name and capabilities
with your service's actual values before validation.

### Declare `ownsSchema`

A service that creates and migrates its own Postgres schema declares it in
`service.json`:

```json
{
  "id": "conditions-ingest",
  "name": "Conditions ingest",
  "version": "1.0.0",
  "quality": "community",
  "ownsSchema": "conditions",
  "container": {
    "image": "ghcr.io/your-org/conditions-ingest",
    "tag": "1.0.0",
    "expose": [4000],
    "memory": "512m",
    "healthcheck": {
      "type": "http",
      "path": "/health",
      "port": 4000,
      "interval": "30s",
      "timeout": "10s",
      "retries": 5,
      "startPeriod": "30s"
    }
  },
  "provides": ["conditions-ingest"]
}
```

Before installation, add the actual `container.digest` (`sha256:<64 lowercase
hex digits>`) of your published image. The portable service validator accepts a
manifest without it, but host admission rejects an unpinned community image.
Use the digest produced by your build/publish workflow; the illustrative image
above is not a deployable artifact.

`ownsSchema` must be a lowercase Postgres identifier that starts with a letter
and has at most 63 characters (`[a-z][a-z0-9_]{0,62}`). The platform applies no migration and grants nothing,
it is entirely your service's responsibility.

### Set resource limits

The platform runs every service on one host, so a community service declares
the most memory it may use. `container.memory` is required and must be a literal
size of at least `6m` with a `k`, `m` or `g` unit, such as `"512m"` or `"1g"`; validation rejects
a missing value and a Compose reference such as `${MEMORY:-512m}`, which the
renderer would write as plain text. The scaffold starts at `"256m"`. Set it above
your service's real peak, because Docker kills a container that exceeds it.

The renderer also gives every community container a limit of 512 processes and
threads (`deploy.resources.limits.pids`) and `no-new-privileges`, which stops a process from gaining
privileges through a setuid binary or file capability. Neither has a manifest
field. An image that starts as root and drops to its own user, for example with
`gosu`, keeps working; one that relies on `sudo` or a setuid helper does not, so
run it as an unprivileged user from the start. First-party services get no
process limit, and only some of them get the privilege lock. See the [service manifest](./service-manifest.md#quality-tiers) for
the full community sandbox.

### Migrate idempotently on boot

Your service must create and evolve its schema during container startup, before
it begins serving traffic. For an initial schema, use idempotent DDL:

```sql
CREATE SCHEMA IF NOT EXISTS conditions;

CREATE TABLE IF NOT EXISTS conditions.observations (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id   text NOT NULL,
  observed_at timestamptz NOT NULL,
  geometry    geometry(Geometry, 4326) NOT NULL,
  payload     jsonb NOT NULL
);

CREATE INDEX IF NOT EXISTS conditions_observations_geometry_idx
  ON conditions.observations USING GIST (geometry);
```

Run these statements in your service's startup code before the HTTP listener
binds. Later versions need ordered migrations for changes such as types, constraints
and data backfills. Use a migration ledger and appropriate locking;
`CREATE TABLE IF NOT EXISTS` alone does not upgrade an existing table.

Each service declares one owned schema. Cross-schema writes by a community
service are outside the contract. `ownsSchema` creates no database role, grants
or network access. Community services run on isolated networks and cannot reach
platform Postgres by default. To run this SQL, request a role with the
privilege `create-schema:conditions` and the platform service `postgis`:

```json
"requests": {
  "platformServices": ["postgis"],
  "database": { "roles": [{ "name": "conditions_ingest", "privileges": ["create-schema:conditions"] }] }
}
```

The administrator approves both grants in the install review, and the platform
creates the role and hands your container its connection string as the Docker
secret `/run/secrets/DATABASE_URL` (with `DATABASE_URL_FILE` set). The role may
create only the schemas it names and cannot run `CREATE EXTENSION`; PostGIS
is already in `extensions`, on its search path. See
[Database roles](./service-manifest.md#database-roles) for the limits.

Reach a built-in service by its project-unique name `openmapx-<service-id>`,
for example `openmapx-postgis` on the network the grant
`platform-service:postgis` joins, never by its bare ID: installation refuses a
community service whose environment, command, healthcheck or configuration
defaults name a built-in service such as `postgis` as a host.
Service IDs and network aliases may not start with `openmapx-`; see
[Network names](./service-manifest.md#network-names).

### How the service gets installed

A service ships in an extension bundle (next section). When the operator installs
the bundle, the orchestrator clones your service repo at the pinned ref into the
host's service registry, enables the service, renders compose, and starts the
container within one queued job. Named volumes provide persistence where declared. Your service must gate its
own readiness on completed migrations; Compose startup alone does not prove
that its schema or the consuming API is ready. The bundle is the unit of installation; no separate service-repository
registration is needed.

## Wire them together

### Bundle it as an extension

A coupled extension uses one `extension.json` to identify the integration
artifact by SHA-256 and each service repository by ref. A tag or branch can
move between previews; use a commit SHA for reproducible publication. An omitted
ref resolves to HEAD at installation. The host records the resolved commit. Emit it with
the authoring CLI:

```sh
openmapx-ext bundle \
  --id conditions --name "Conditions" --version 1.0.0 --platform 1.0 \
  --service "https://github.com/<owner>/<repo>,v1.0.0,conditions-ingest" \
  --integration "https://github.com/<owner>/<repo>/releases/download/v1.0.0/conditions.tar.gz,<sha256>,conditions" \
  --out extension.json
```

To author configuration along with the components, use a complete source document:

```sh
openmapx-ext bundle --input extension.source.json --out extension.json
openmapx-ext validate extension.json --kind extension
```

The input can include `config`, the extension's settings (see
[below](#extension-settings-config)). Do not combine `--input` with metadata or component flags. Validation finishes before the output file is written.

Publish `extension.json` at an HTTPS URL after the artifacts and service revision it references are available. Catalog verification binds the exact manifest bytes to a SHA-256 pin; a moving URL or catalog inclusion alone does not establish verified trust. A manifest that is to be listed as verified must give every service a `ref` that is a full 40-character commit; a host refuses to install a verified entry whose manifest names a tag or a branch. Updates to verified content require reviewed pins for the new version, and a host offers an update only when the new `version` is higher by semantic-version order. A catalog may list one pre-release entry (`"prerelease": true`) beside the stable one; hosts offer it only to administrators who turned pre-releases on for that extension. Direct-URL installs remain community trust. See [Community extensions](../administration/community-extensions.md) for the current catalog and update rules.

Manifest, integration-artifact, service-repository, and custom-catalog URLs must use HTTPS and must not contain a username, password, query, or fragment. Put authentication in a reviewed runtime credential flow instead of a signed or credential-bearing acquisition URL; OpenMapX persists extension provenance and does not support request-only secrets for extension downloads. Service repositories are also limited to the supported public Git hosts and default HTTPS port. The authoring CLI applies the same locator contract when validating or emitting a bundle.

### Extension settings (`config[]`)

An extension's settings are the entries of its manifest's `config` array. Each
entry is one value, entered or generated once for the whole extension, that
reaches every target the entry names:

```json
"config": [
  {
    "key": "instanceId",
    "targets": [
      { "component": "service:conditions-ingest", "key": "CONDITIONS_INSTANCE_ID" },
      { "component": "integration:conditions", "key": "instanceId" }
    ]
  },
  {
    "key": "feedToken",
    "secret": true,
    "generated": true,
    "targets": [
      { "component": "service:conditions-ingest", "key": "FEED_TOKEN" },
      { "capability": "road-conditions-feed" }
    ]
  }
]
```

Admission refuses a manifest that breaks any of these rules:

- A `key` is lowerCamel (`instanceId`), at most 64 characters, and unique; a
  manifest has at most 64 entries.
- `targets` holds 1 to 16 targets, each one of:
  - `{ "component": "service:<id>", "key": "<KEY>" }`: a key of that service's
    `configSchema`, in its `UPPER_SNAKE` style;
  - `{ "component": "integration:<id>", "key": "<key>" }`: a key of that
    integration's `configSchema`, in its lowerCamel style;
  - `{ "capability": "<name>" }`: the platform services that consume the
    capability. It must be a capability a platform service consumes (today
    only `road-conditions-feed`, which data-manager reads) and that a service
    of the same extension provides; see
    [Providing a capability to the platform](./service-manifest.md#providing-a-capability-to-the-platform).
- A component target names a component the same manifest declares, and each
  component key, like each capability, receives at most one entry.
- `secret` matches the target field: a field marked `"x-openmapx-secret": true`
  needs a secret entry, any other field a non-secret one, and a non-secret
  field must be a `string` field. A capability target needs `secret`.
- `generated: true` needs `secret`. A secret takes no `default`; a `default`
  has at most 4,096 characters and must be accepted by every field it reaches.
- Every key that a service which is not `optional` lists as `required` is set
  by an entry or has a default in that service's schema.

An entry is **required** when it is neither generated nor has a default and it
reaches a required key of a service that is not optional. The install review
asks for every required value and offers the others. A value has at most 8,192
characters, a secret at most 16,384. Each non-secret value is checked against
the schema of every field it reaches, with the validator of that component's
own settings form, before any job is queued: a refusal is
`400 INVALID_EXTENSION_SETTING` with the key and the reason, never the value. A
secret value is only checked for being present and within its length limit;
your service checks its form. An empty value means "not set" for an entry that
is not required.

A **generated** value is 64 lower-case hexadecimal characters (32 random
bytes). The platform creates it once, at the first install, and keeps it across
updates and reinstalls, so a service may seal data with it.

How a value arrives:

- A service gets a non-secret value as the environment variable of its key,
  and a secret as the Docker secret `/run/secrets/<KEY>` with `<KEY>_FILE`
  naming it, as any other value of its `configSchema`.
- An integration gets a non-secret value in its resolved configuration and
  reads a secret with `ctx.secrets.get("<key>")`.
- A consuming platform service gets a capability's value as a secret file
  beside the provider's address.
- A component key an entry targets is managed by the extension: the service
  and integration forms label it **extension setting** and refuse to change it
  (`409 MANAGED_BY_EXTENSION_SETTING`, with the extension id and the setting
  key).

What an update does to stored values:

- Stored values stay; their targets follow the new version's manifest.
- An entry the new version drops is deleted, except a generated value: it
  stays, reaching nothing, so a later version that declares the entry again
  gets the same value.
- An entry that becomes secret has its stored value sealed. An entry that stops
  being secret keeps its sealed value but delivers nothing until an
  administrator enters it again; the review counts it as not set, so it asks
  for a required one.
- A new required entry needs a fresh review: an update without a confirmation
  is refused before it changes anything, naming the setting.
- An update that fails and is rolled back removes the rows it added and leaves
  the others as they were. A generated value it created for a setting the
  installed version does not declare is kept, unread by that version, so the
  next attempt of the update gets the same value; the volumes the update
  created are removed.

After the install, an administrator changes settings with **Settings** on the
extension's row under **Admin → Extensions → Installed**, or through
`PUT /api/admin/extensions/<id>/settings`; the CLI has no command for it.

Names an extension uses are claimed for it. Its service ids, integration ids,
database roles and schemas belong to the extension that first installed them,
also after an uninstall that keeps its data, and another extension that asks
for one is refused before anything changes. The extension ids `catalog`,
`install`, `install-preview`, `installed`, `refresh-catalog`, `retained`,
`sources` and `update` are reserved for the admin API's own paths.

### End-to-end install

The operator queues one installation job for the bundle. It installs the
components, applies configuration, starts services and reloads integrations:

```sh
SESSION="$HOME/.local/state/openmapx/admin-session"   # the operator's administrator session cookie
pnpm openmapx ext preview https://example.com/extension.json --session-file "$SESSION"
# Inspect the complete output, then confirm exactly what it showed:
pnpm openmapx ext install https://example.com/extension.json --confirmation <fingerprint> --set instanceId=maps.example.org --session-file "$SESSION"
# Catalog IDs also work.
```

A queued response is acceptance only. Inspect Activity for the terminal result.
The installer records rollback/recovery state, but installation is not a single
atomic transaction across files, configuration, containers, application state
and service-owned database migrations. Failed or unknown host application can
require reconciliation. Design migrations and test recovery accordingly.

For the operator, updating is `pnpm openmapx ext update <id>` (or the **Update**
action in the admin panel, offered once the store sees your newer release); it
applies the new component set as one job. The companion service remains
responsible for schema compatibility and migration recovery. Something installed directly by URL (not via a
catalog) is updated by previewing and installing the newer `extension.json` URL again, with
`pnpm openmapx ext install <newer extension.json url> --confirmation <fingerprint>`.
For a catalog update that asks for a new grant, host port, required setting or
integration, adds code that runs in the API or the browser to an integration
that had none, or comes from a source of another trust level, run `pnpm openmapx ext preview <id>` first, review its changes, commits, grants,
source trust and full security rating, then use
`pnpm openmapx ext update <id> --confirmation <fingerprint>`. Without a
confirmation, the update job refuses such an update before it changes anything
and names what was added. A changed snapshot requires new deliberate review;
there is no automatic consent or retry. Preview may fetch and stage repositories.

A critical advisory blocks preview, admission and execution of every version up to
its `maxVersion` (every version when it has none) until cleared. Install/update/remove print a validated queued
job ID (HTTP 202); check **Admin → Activity** for completion. The CLI does not watch
jobs. Reads use 30-second deadlines, preview and writes 180 seconds. A timeout is
ambiguous and does not cancel host work; check Activity before deliberately
retrying. Respect 429 `Retry-After` for the independent preview and shared
install/update buckets, each one request per 30 seconds. After an explicit
`ext preview`, allow the preview bucket's limit before invoking install/update:
those commands obtain another fresh preview and exit on 429 without retrying.

## Caveats

**Runtime isolation.** Integration artifacts require a SHA-256 pin. The API
imports an integration's declared backend bundle into its own process with full
access; its check of the bundle's imports before loading catches packaging
mistakes and is not a sandbox. Service containers run subject to the
[community service restrictions](./service-manifest.md#quality-tiers). The
data-manager does not execute community integration modules; the web page loads
an integration's declared browser bundle, which runs with the page's full
access. Network isolation still permits outbound internet traffic
and any explicitly reviewed built-in bridge connections.

**Platform-version compatibility.** The host rejects an integration whose
declared protocol major differs from the host, or whose required minor exceeds the host’s minor. Use exactly `major.minor`; legacy range strings such as `>=1.0.0` must be corrected to `1.0`. Pin a `platform` field in your
`manifest.json` and test against each OpenMapX release before publishing a new
artifact.

**Bundle persistence.** Installed integration bundles live in
`infra/docker/state/ops-agent/custom-integrations/<id>/` on the host, which
the API bind-mounts read-only; they survive container restarts; removing the integration with
`pnpm openmapx integrations remove <id>` deletes the integration artifact. For a
bundle managed by the Extensions store, use `pnpm openmapx ext remove <id>` so
component ownership and installed-extension bookkeeping are updated together.
Neither command is a schema rollback for the companion service.

**Service secrets.** Declare operator-facing non-sensitive settings in `configSchema`;
the renderer forwards resolved values into the service environment. `envVars`
documents expectations but does not pass the deployment `.env` into a community
container. Community Compose interpolation is disabled. Sensitive credentials
should instead be declared as `configSchema` properties marked
`"x-openmapx-secret": true`: the admin panel's credential vault encrypts them and
the renderer mounts each as a file-based Docker `secret`, which your service reads
through the matching `<KEY>_FILE` environment variable. List settings and
secrets the service cannot run without in the schema's root `required` array:
OpenMapX then refuses to apply a configuration that enables the service until
the operator has supplied each one, and names the missing keys. See
[`configSchema`](./service-manifest.md#configschema).

## See also

- **[Service manifest](./service-manifest.md)**: the full `service.json` schema:
  `ownsSchema`, `provides`, `consumes`, `volumes`, `bindMounts`, quality tiers,
  and security constraints.
- **[Community extensions](../administration/community-extensions.md)**: the
  operator's view: installing, updating, removing, catalog sources, and the trust
  model.
- **[Integration system](./integration-system.md)**: the manifest schema, the
  built-in `IntegrationContext` surface, community restrictions, and the
  loader-to-host lifecycle in depth.

Attribution placement follows the [shared placement contract](./licensing.md#attribution-placement). Capture reviewed binding policies with actual records; declarative metadata cannot authorize code or usage rights. Unknown agreements remain visible, and source/product overrides require dated evidence. Image authors, frame branding and per-view credits stay adjacent.
