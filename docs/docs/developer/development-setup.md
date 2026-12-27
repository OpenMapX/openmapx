---
title: "Run OpenMapX from source"
description: "Start a local web app and API with PostGIS and Valkey, then check your changes."
---

# Run OpenMapX from source

Use this setup to change OpenMapX itself. To run a server for other people, use the [installation guide](../install/getting-started.md). To publish an add-on from another repository, start with [Build an external extension](./building-an-external-extension.md). To call a running instance, see [Use the HTTP API](./using-the-api.md).

## Prerequisites

Install Git, Node.js (see [.nvmrc](https://github.com/OpenMapX/openmapx/blob/main/.nvmrc)), the pnpm version pinned in [package.json](https://github.com/OpenMapX/openmapx/blob/main/package.json), Docker Engine with Compose v2 and OpenSSL. Leave ports 3000, 3001, 5432 and 6379 free. The instructions assume a fresh checkout and new development database volumes.

## Clone and install

```bash
git clone https://github.com/OpenMapX/openmapx.git
cd openmapx
pnpm install --frozen-lockfile
```

Run commands from this directory. The checkout uses `pnpm openmapx` to run the CLI directly. The [documentation site](./documentation.md) has its own dependencies.

## Start the database and cache

Create the service environment file and print the checkout path.

```bash
cp infra/docker/.env.example infra/docker/.env
chmod 600 infra/docker/.env
pwd
```

In `infra/docker/.env`, set `DOMAIN=localhost` and set `OPENMAPX_HOST_DIR` to the absolute path above. Set `POSTGRES_PASSWORD` and `BETTER_AUTH_SECRET` to separate random values. Run `openssl rand -hex 32` once for each. Keep these values and the generated secrets when reusing volumes.

```bash
pnpm openmapx services start --preset dev
pnpm openmapx services status
```

The `dev` preset starts PostGIS (`postgis` on port 5432) and two Valkey services (`redis` on 6379 for cache and `redis-control` on 6380 for coordination). All bind to loopback. Wait for all three to become healthy. If startup fails, check for occupied ports or credentials left in existing volumes. Inspect the database logs with `pnpm openmapx services logs postgis -f`.

## Run the API

The host processes have separate environment files. The CLI's environment stays with the CLI.

```bash
cp apps/api/.env.example apps/api/.env
chmod 600 apps/api/.env
cp apps/web/.env.example apps/web/.env.local
```

In `apps/api/.env`, set `BETTER_AUTH_SECRET` to the same value as in `infra/docker/.env`. Uncomment `OPENMAPX_SECRETS_KEY_FILE`. Set `HOST=127.0.0.1` to keep development endpoints on your machine and `BETTER_AUTH_URL=http://localhost:3001` to match the browser hostname. Check that the following entries point to the files the CLI generated. Paths resolve from `apps/api`.

```dotenv
DATABASE_URL=postgresql://openmapx_api@localhost:5432/openmapx
DATABASE_PASSWORD_FILE=../../infra/docker/secrets/postgres-api-password
REDIS_URL=redis://localhost:6379
REDIS_CONTROL_URL=redis://localhost:6380
REDIS_PASSWORD_FILE=../../infra/docker/secrets/redis-password
OPENMAPX_SECRETS_KEY_FILE=../../infra/docker/secrets/secrets-key
```

The API uses the `openmapx_api` role to apply committed migrations on startup. Keep the password out of `DATABASE_URL` when using the file. The vault key protects stored credentials. A missing key can prevent the integration host from starting. Set only one of `OPENMAPX_SECRETS_KEY_FILE` and `OPENMAPX_SECRETS_KEY`.

```bash
pnpm -C apps/api dev
```

Leave the process running. In a second terminal at the repository root, run `curl -fsS http://localhost:3001/health`. Expect `{"status":"ok"}`. If migrations fail, check the database role and paths above before retrying. Avoid `db:push` on this database because it skips custom migration SQL.

## Run the web app

```bash
pnpm -C apps/web dev --hostname 127.0.0.1
```

Open [localhost:3000](http://localhost:3000). The default map can use OpenFreeMap without a key. For a blank map, check `NEXT_PUBLIC_API_URL=http://localhost:3001` in `apps/web/.env.local`, the [API response](./using-the-api.md) and requests for map tiles. Use `localhost` consistently so the web origin matches `CORS_ORIGIN` and the authentication settings.

To test administration, [create and promote an account](../install/getting-started.md#4-set-up-your-administrator). Prefix the commands with `pnpm`, for example `pnpm openmapx users list`.

Stop each process with Ctrl+C. To stop the containers while keeping their volumes, run `pnpm openmapx services stop --preset dev`.

## Optional self-hosted backends

Routing, geocoding, transit and OSM query engines need separate [service selection](../install/managing-services.md) and [prepared data](../install/preparing-data.md). Docker names such as `openmapx-valhalla` resolve inside the Docker network. A host-run API cannot reach them by those names, and a service binding can take precedence over a URL override. Use the managed deployment for work that needs the API and engines on the same network.

For a separate host-run data-manager, set `DATA_MANAGER_TOKEN_FILE=../../infra/docker/secrets/data-manager-api-token` in `apps/api/.env` and configure the data-manager's own token files. For erasure testing, set up the erasure journal and key as described in [the API environment example](https://github.com/OpenMapX/openmapx/blob/main/apps/api/.env.example).

## Check a change

Run `pnpm exec vitest run <path>` from the repository root for a focused test, for example `pnpm exec vitest run apps/api/src/routes/__tests__/capabilities.test.ts`. Follow the [contribution checks](https://github.com/OpenMapX/openmapx/blob/main/CONTRIBUTING.md#quality-bar) for the rest. The commit hooks check staged formatting, lint and the commit message.

For a new feature, see the [architecture](./architecture.md), [built-in integration walkthrough](./writing-an-integration.md) and [API route guide](./api-surface.md).

## Native mobile development

The Expo host in `apps/mobile` needs its own native toolchains. See [Mobile architecture](./mobile-architecture.md) and [device checks](./mobile-feasibility.md) for what to run on each platform.

## API migrations

Check `apps/api/src/db/migrations/released-migrations.json` before changing the schema. Leave the list empty until [preparing the first release](./product-releases.md#prepare-a-candidate). The upgrade rehearsal builds its own list in memory. The release preparation command records each migration’s tag, journal timestamp and SQL checksum in the file. Review and commit that change with the release. Never clear a prepared list, edit a listed migration or reuse its timestamp. Existing databases could skip a change.

1. Edit the schema exported from `apps/api/src/db/schema.ts`. Use timezone-aware timestamps, database-generated `uuidv7()` for random IDs and generated identity columns for integer counters. Keep natural keys and Better Auth IDs as text.
2. Generate migrations according to the release list. Keep journal timestamps strictly increasing.
   - **Empty list** — Keep exactly two migrations. Save `0001_database_objects.sql` outside the migrations directory. Move the SQL files and the entire `meta` directory out of the way, leaving the release list in place. Run `pnpm -C apps/api db:generate --name baseline` and then `pnpm -C apps/api db:generate --custom --name database_objects`. Restore the saved custom SQL into the new second file and update it for any objects or initial rows that Drizzle cannot generate. If its journal timestamp changes, update `PROVIDER_POLICY_BASELINE` in `packages/cli/src/lib/provider-baseline.ts` and the matching `databaseMigrationHead` in `packages/core/src/services/__fixtures__/release-provenance.ts`. Run `pnpm exec vitest run scripts/first-installed-updater.test.ts` to check that the CLI and release metadata agree. Use an empty database and new storage. Do not restore a backup from an earlier baseline.
   - **Listed migrations** — Append a migration with `pnpm -C apps/api db:generate` for schema changes or `pnpm -C apps/api db:generate --custom --name <name>` for data or custom SQL. Keep the baseline and all released migrations intact.
3. Review the SQL and journal. Test against a disposable migrated database. To apply migrations explicitly, run `pnpm -C apps/api exec node --env-file=.env node_modules/drizzle-kit/bin.cjs migrate`.
4. Commit the migration and snapshots together. Run `pnpm check-drizzle-drift` with a clean migrations directory. If generation asks a question or changes files, resolve it and inspect the resulting diff.

For Better Auth indexes, edit `apps/api/src/auth/schema-indexes-plugin.ts`. Regenerate `auth-schema.ts` with `pnpm -C apps/api auth:generate` using a disposable migrated database and a valid `BETTER_AUTH_SECRET`. Check the result before formatting it with `pnpm exec biome check --write apps/api/src/db/auth-schema.ts`. A configuration failure can leave an empty file. Restore a known good copy before retrying, then follow the migration steps above.

## Contribute

Read [Contributing](https://github.com/OpenMapX/openmapx/blob/main/CONTRIBUTING.md) for issue triage, the CLA, required checks and pull requests. For your first change, look for a [good first issue](https://github.com/OpenMapX/openmapx/labels/good%20first%20issue). To edit the guides, [run the documentation locally](./documentation.md#verify-a-change).
