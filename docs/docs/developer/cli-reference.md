---
title: CLI reference
description: Commands and authentication for service management, data jobs, extensions, backups, and catalog pins.
sidebar_position: 8
---

# CLI reference

Run `openmapx` from the instance directory as its owner. The [launcher](#launcher) runs the CLI in a container with access to the Docker socket, instance directory and working directory. In a source checkout, use `pnpm openmapx` from the repository root.

Run `openmapx compose release --status` for the installed product release. `openmapx --version` identifies the CLI package. Use `--help` on any command for the flags supported by your installed version.

```bash
openmapx --help
openmapx services start --help
openmapx ext install --help
```

In the tables, replace `<value>` with your own value. Square brackets mark optional arguments. An ellipsis accepts multiple values.

Volume removal, live backup restore, manual backup deletion and pruning, dataset cleanup, basemap pruning, transit source removal and extension purge ask for confirmation. At the `[y/N]` prompt, enter `y` or `yes` to proceed. Pass `--yes` to skip the prompt. Without a terminal or `--yes`, these commands exit with status 1 before making changes.

## Find a command

| Task                | Commands                                                                                           |
| ------------------- | -------------------------------------------------------------------------------------------------- |
| First deployment    | [init](#init), [launcher](#launcher), [compose](#compose), [services](#services)                   |
| Health and recovery | [check](#check), [attention](#attention), [system](#system), [control](#control)                   |
| Maintenance         | [backup](#backup), [update](#update), [cache](#cache), [users](#users)                             |
| Data and plugins    | [data](#data), [transitous](#transitous), [extensions](#extensions), [integrations](#integrations) |

## Environment

Put deployment settings in `infra/docker/.env`. Compose interpolates that file. Exported variables take precedence for the source CLI. The launcher reads `OPENMAPX_ROOT_DIR` to locate the instance and refuses a remote Docker context. It does not forward arbitrary shell variables to the CLI container.

| Variable                    | Default                 | Used by                                                                                                         |
| --------------------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------- |
| `DOMAIN`                    | `localhost`             | the public domain baked into renders, and the admin API origin `https://DOMAIN` that online `ext` commands call |
| `DATA_MANAGER_URL`          | `http://localhost:4000` | the `data` commands                                                                                             |
| `OPENMAPX_REGION`           | (unset)                 | fallback region for `data` downloads/builds                                                                     |
| `OPENMAPX_ENABLED_SERVICES` | (unset)                 | overrides the persisted service selection                                                                       |
| `OPENMAPX_ROOT_DIR`         | (nearest instance)      | the instance directory, read from the shell by the launcher (see above) and in a development checkout           |
| `OPENMAPX_DEBUG`            | (unset)                 | `1` adds a stack trace to errors, as described below                                                            |

A failed command prints why and exits with a nonzero status. For a [bug report](https://github.com/OpenMapX/openmapx/issues/new/choose), repeat it with `OPENMAPX_DEBUG=1`. Errors then include a stack trace, unless the command reports them in its own words, such as `Pull failed`. With the launcher, set the variable in `infra/docker/.env` and remove it afterwards.

The `data` commands authenticate to Data Manager with the token in `infra/docker/secrets/data-manager-host-cli-token`.

### Administrator session

Online `system diagnostics`, `attention`, `ext browse`, `ext list`, `ext retained` and `ext prereleases` require a full administrator's session. Pass a private session file with `--session-file <path>`, kept in a directory only you can read, such as one made with `mkdir -m 700 update-work`. The CLI expects a single cookie, `better-auth.session_token=…` or its `__Secure-` variant, in a file you own with mode `0600` and only one link. Keep it out of shell history, logs and support reports. The session needs at least two minutes remaining. Remove the file after use.

The CLI sends the cookie to `https://DOMAIN` and refuses redirects. Override this with `--api-origin` only for an origin you trust. Requests that change state also send that origin in the `Origin` header. On `403`, check the API's `CORS_ORIGIN`. For the development environment example, use `--api-origin http://127.0.0.1:3001 --allow-loopback-http`.

## `services`

See [Manage services](../install/managing-services.md) for selection, dependencies, presets and when to restart or recreate a service.

| Command                     | Description                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `services list`             | List discovered services as a table. Filters: `--capability <cap>`, `--quality <built-in\|community>`, `--enabled`.                                                                                                                                                                                                                                                                                                                                    |
| `services get <id>`         | Print one service's full manifest as JSON.                                                                                                                                                                                                                                                                                                                                                                                                             |
| `services selected`         | Show the requested roots and the effective set after dependency expansion.                                                                                                                                                                                                                                                                                                                                                                             |
| `services enable <ids...>`  | Persistently add root services to `infra/docker/state/host/service-selection.json`. Refuses an id that is not installed and then saves nothing.                                                                                                                                                                                                                                                                                                        |
| `services disable <ids...>` | Persistently remove root services from the selection file.                                                                                                                                                                                                                                                                                                                                                                                             |
| `services build <ids...>`   | Build prepared artifacts for the named services, then re-render and re-link. Flags: `--region <region>`, `--continue-on-error`. MOTIS has no build; `data sync` prepares it.                                                                                                                                                                                                                                                                           |
| `services build-all`        | Build every installed service that declares a build, in order. Use `--preview` to inspect the plan. Accepts `--region <region>` and `--fail-fast`.                                                                                                                                                                                                                                                                                                     |
| `services start [ids...]`   | Render, apply hardlinks, start the dependencies without replacing them (`up -d --wait --no-recreate`), then `docker compose up -d --no-deps` the named services. Flag: `--preset <names>`.                                                                                                                                                                                                                                                             |
| `services stop [ids...]`    | `docker compose stop` the named services. Refused while another operation holds one of them. Flag: `--preset <names>`.                                                                                                                                                                                                                                                                                                                                 |
| `services restart [ids...]` | In-place reboot (`docker compose restart`); does **not** re-render. Refused while another operation holds one of the services. Flag: `--preset <names>`.                                                                                                                                                                                                                                                                                               |
| `services recover-due`      | Publish host status, check the release channel when due and restart services that stay unhealthy within the [watchdog's limits](../administration/monitoring.md#watchdog). Run every minute on the host as the deployment account.                                                                                                                                                                                                                     |
| `services update [ids...]`  | Pull the images, render, apply links, start dependencies without replacing them, then replace the named services (`up -d --force-recreate --no-deps`). Before replacing `api`, it stops `api` and migrates in a one-off container, which may start or replace its dependencies. Use `--preset <names>` to select a group or `--no-deps` to skip starting dependencies. For Data Manager and app releases, follow [Upgrading](../install/upgrading.md). |
| `services status [id]`      | Container status table for one or all services, including stopped containers (`docker compose ps --all`).                                                                                                                                                                                                                                                                                                                                              |
| `services logs <id>`        | Stream service logs. Flags: `--tail <n>` (default `100`), `--follow`.                                                                                                                                                                                                                                                                                                                                                                                  |
| `services capabilities`     | Inventory the capability and data-type vocabulary across the registry. Flag: `--unrecognised`.                                                                                                                                                                                                                                                                                                                                                         |

`services enable` and `services disable` refuse to edit the selection file when `OPENMAPX_ENABLED_SERVICES` is set. Use `openmapx services start --help` to list [presets](../install/managing-services.md#presets) for your version. You can combine preset names with explicit service IDs.

## `compose`

Use [installation](../install/getting-started.md) for a new instance and [updates](../install/upgrading.md) to change a running release. Compose uses the selected service manifests. Keep generated files under CLI control.

| Command                         | Effect                                                                                                                                                                                                                                                                        |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `compose release`               | Select and pin the release configured by `OPENMAPX_RELEASE`. Use `--check` to cache metadata without changing the pins, or `--status` to inspect pins offline.                                                                                                                |
| `compose render`                | Generate configuration, the link plan and missing platform secrets. The launcher must match the pinned release. `--services <ids>` or `--preset <names>` selects services for this render and leaves the selection file unchanged.                                            |
| `compose up`                    | Render and start the entire selection, preserving existing release pins. Check for a pending link job if Data Manager reports busy.                                                                                                                                           |
| `compose down`                  | Stop the stack. **`compose down --volumes --yes` also deletes named volumes, including the database.**                                                                                                                                                                        |
| `compose pull [ids...]`         | Pull the named images, or all images in the generated stack when you omit the IDs. Running containers stay unchanged.                                                                                                                                                         |
| `compose rotate-redis-password` | Rotate the Valkey password and reconcile its access file. Stop clients before passing `--confirm-clients-stopped`. Follow [the rotation procedure](https://github.com/OpenMapX/openmapx/blob/main/infra/docker/secrets/README.md#redis-password-and-redis-aclconf-generated). |

`stable` and `preview` require published releases. Neither falls back to `main`. Only a source checkout can use `compose release --clear` or `OPENMAPX_RELEASE=local`. See [release selection](../install/configuration.md#clear-the-release-pin) and [rendering the stack](../install/managing-services.md#rendering-the-stack).

## `update`

Read [Update and roll back](../install/upgrading.md) before changing releases. Keep a verified backup. Every `update` command works from the host without an administrator session, even when the API fails.

| Command         | Effect                                                                                                                                                                                                                            |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `update check`  | Check the configured release channel. Print the release, manifest digest and why it cannot be applied, or the matching apply command.                                                                                             |
| `update apply`  | Apply the checked `--release-id` and `--digest`: download its images, take the pre-update backup (`--no-backup` prevents a revert), migrate and replace services. After an interruption, check `update status` before proceeding. |
| `update status` | Inspect an open update, its failure, held operations and available recovery commands.                                                                                                                                             |
| `update finish` | Resume migration and replacement on the target release, or release services still held by a launcher that stopped during preparation or after a commit.                                                                           |
| `update revert` | Return to the previous configuration and restore the pre-update database. Changes since that backup can be lost.                                                                                                                  |

A successful `update check` means the check ran. Read the result before applying. An open update blocks conflicting changes. If a command reports an unresolved operation, check [the recovery procedure](../install/upgrading.md#operations-whose-outcome-is-unknown) before releasing anything.

## `system`

Run `openmapx system converge` on the host to recreate eligible containers that differ from the applied configuration. It needs no administrator session. It uses local images, applies the required data links and verifies each replacement. It leaves missing, stopped, paused or unreadable services alone and skips protected services that would change image. If Data Manager is deferred, run the command again after the other services match.

An open update or competing maintenance blocks this command. If the outcome is unknown, follow [the recovery procedure](../install/upgrading.md#operations-whose-outcome-is-unknown) before retrying.

`system diagnostics --session-file <path>` downloads a support report through the administrator API. Use `system diagnostics --offline` without session options if the API is down. The offline report uses container and host information and omits API-only sections. Specify `--out <file>` to write to a new private file. Review logs in the report before sharing.

## `control`

Run `openmapx control status` on the host first. Check the owning operation, locks and actual container state. **Never clear a lock or lease while its owner could still be working.** Review [unknown outcomes](../install/upgrading.md#operations-whose-outcome-is-unknown) before acting. Changes are audited in `infra/docker/state/host/control-audit.jsonl`.

| Command                                             | Effect                                                                                                                                                                                  |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `control resolve --op <key> --as committed\|failed` | Record a verified outcome and settle the operation. Data Manager settles its own jobs.                                                                                                  |
| `control clear --op <key>`                          | Release an abandoned operation. A prepared configuration can still require `control resolve`. A data job stays open until Data Manager has settled it.                                  |
| `control clear --lock <name>`                       | Clear the stale lock identified by a busy message once you have confirmed the holder exited.                                                                                            |
| `control rollback`                                  | Preview a return to a retained release. `--yes` replaces drifted services and reverts later configuration. It leaves `.env` and the database in place and refuses incompatible schemas. |
| `control safe-mode on\|off`                         | Change [safe mode](../administration/safe-mode.md) and restart the running API. The setting persists even if a held service prevents the restart.                                       |

## `data`

Download source data, build prepared artifacts, and keep consumer directories linked to producer data through the data-manager. For regions, hardlinks and authenticated feeds, see [Preparing data](../install/preparing-data.md).

| Command                               | Description                                                                                                                                                                                                                                                                      |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `data download <kind> [region]`       | Download source data. `kind` is `osm` (takes `[region]`), `fonts`, or `gtfs`. The `gtfs` spelling starts the same transactional sync as `data sync`; its only feed flag is `--countries <list>`.                                                                                 |
| `data convert <kind> [region]`        | Derive a secondary format from a download. `kind` is `overpass` (OSM PBF → bzip2).                                                                                                                                                                                               |
| `data update [region]`                | Refresh selected source data and prepare enabled builds. Use `--preview` to inspect the plan, `--countries <list>` to request transit, `--allow-transit-restart` to permit an interrupting promotion and `--fail-fast` to stop on the first failed build.                        |
| `data activate-valhalla`              | Preview a [Valhalla graph build](../guides/routing-engines.md#prepare-or-replace-a-managed-graph). With the service stopped, use the printed `--approve` command during maintenance.                                                                                             |
| `data sync`                           | Queue a transactional transit-source sync. Flag: `--countries <list>`. The command returns a job id; promotion changes the active set only after the candidate passes.                                                                                                           |
| `data source list`                    | List requested and active transit sources together with origin, region, and lifecycle state.                                                                                                                                                                                     |
| `data source add <url>`               | Add an operator source and queue a sync. Required: `--name`, `--region`, `--attribution`, plus `--license-spdx` or `--license-url`.                                                                                                                                              |
| `data source remove <sourceId> --yes` | Remove an operator source's saved metadata and queue a sync. Catalog sources cannot be removed.                                                                                                                                                                                  |
| `data source disable <sourceId>`      | Reversibly disable a catalog or operator source and queue a sync; its metadata is retained.                                                                                                                                                                                      |
| `data source enable <sourceId>`       | Re-enable a disabled catalog source and queue a sync.                                                                                                                                                                                                                            |
| `data export <service> <bundle>`      | Write a built artifact (`tileserver`, `osrm`, `otp`, `pelias`) and its checksummed manifest as a tar bundle. Print its SHA-256. `-` streams the bundle to stdout and prints the digest to stderr.                                                                                |
| `data import <bundle>`                | Read a bundle (`-` for stdin). Check `--sha256 <hex>` against the publisher's digest. Confirm [OSRM transfers](../install/preparing-data.md#building-on-another-host) or use `--yes`. Keep the previous generation and apply hardlinks without starting consumers.               |
| `data rollback <service>`             | Publish the previous generation that the last import or rollback kept (`tileserver`, `osrm`, `otp`, `pelias`), the same way as an import. The replaced data becomes the previous generation.                                                                                     |
| `data link`                           | Re-render the hardlink plan from the current selection, then apply and prune it.                                                                                                                                                                                                 |
| `data status`                         | Show the data-manager's tracked dataset inventory. Flag: `--offline` scans `infra/docker/data` directly.                                                                                                                                                                         |
| `data clean <target> --yes`           | After confirmation, remove producer and consumer files for a type or alias (e.g. `osm`, `fonts`). `all` targets every type declared in service manifests and preserves the data root. [Prepare for cleanup](../install/preparing-data.md#cleaning-up).                           |
| `data generate-api-keys`              | Write the Transitous API-key template to `infra/docker/secrets/transitous-api-keys/api-keys.json`, preserving existing values and orphaned keys from the exact cached pins. Flags: `--proposal <id>`, `--output <path>`. No upstream acquisition or mutable repository override. |
| `data overture-sync [region]`         | Run the release-pinned regional refresh: pull and atomic ingest, then start the independently retryable OSM↔GERS link rebuild.                                                                                                                                                   |
| `data overture-pull [region]`         | Resolve exact Overture Places assets through STAC, pull a regional Parquet snapshot, and write its validated release contract.                                                                                                                                                   |
| `data overture-ingest [region]`       | Verify and ingest the newest completed local regional Places snapshot into PostGIS. Pull a partition first; recovery does not discover a different upstream release.                                                                                                             |
| `data overture-conflate [region]`     | Resume the installed release's durable extraction, scoring, exact assignment, or publication phase. Flag: `--restart` deliberately discards saved phases and starts from extraction.                                                                                             |
| `data overture-status`                | Show the installed release, durable phase, cursors, counts, timings, heartbeat age, and last error.                                                                                                                                                                              |
| `data overture-extract [region]`      | Stream OSM POIs from the local PBF and atomically replace `overture_places.osm_pois` (diagnostic/manual use).                                                                                                                                                                    |
| `data search-index build [region]`    | Stream the selected OSM PBF into a staged alias/reference/acronym index, validate it, and publish it atomically.                                                                                                                                                                 |
| `data search-index status`            | Show the active index region, health/staleness, epoch, row counts, fingerprints, timestamps, and last build error.                                                                                                                                                               |
| `data notable-places build`           | Fetch the places many Wikipedias cover from Wikidata and publish them atomically for search ranking.                                                                                                                                                                             |
| `data notable-places status`          | Show the published notable-places snapshot: counts, sitelink threshold, source endpoint, epoch, and last error.                                                                                                                                                                  |

`data link`, `services build`, `services start` and `services update` use the same `/link` route as `compose up`; a build's artifacts are complete by then. They fail instead of warning while data-manager is busy. On a new instance with nothing to link yet, `compose up`, `data link`, `services start` and `services update` skip the request and do not need data-manager to run. A command that holds a lease on its services sends the plan under that lease, so data-manager does not need one of its own.

For the [local worldwide basemap](../guides/map-tiles.md#host-a-worldwide-basemap), use `data openfreemap download [--dry-run]`, then `data openfreemap activate`. Check `status`, trigger a verified replacement with `refresh`, revert with `rollback` or repair an interrupted switch with `recover`. Use `prune --previous --yes` or `prune --staged --yes` to free the second slot. These commands run on the host.

For [Tachyon indexes](../guides/geocoders.md#refreshing-and-sizing), use `data tachyon download [indexes...] [--dry-run]`, `data tachyon status` and `data tachyon rollback <indexes...>`. The [daily host timer](../guides/geocoders.md#refreshing-and-sizing) runs `data tachyon refresh` to update managed files and add new countries for worldwide installations. Set `TACHYON_AUTO_REFRESH=false` in `infra/docker/.env` to pause it.

`data download osm`, `data convert` and the `data overture-*` commands that take a region fall back to `$OPENMAPX_REGION`. The download and those Overture commands stop if you set neither. The selected refresh uses the applied region when it needs street data. Use Geofabrik paths such as `europe/germany`, `north-america/us/california` or `planet`.

The search-index build requires the region's PBF to be registered with the data-manager first. It supports one active region (or `planet`) and never runs implicitly during API startup. Downloading a newer PBF marks the published index stale; run the build command again when you are ready to pay the CPU, database, and temporary-disk cost.

## `extensions`

`ext` is an alias for `extensions`. Run preview, install, update, disable, enable, remove, purge, settings and recover on the host without an administrator session. These commands require the running API container except for offline disablement. The remaining commands need an [administrator session](#administrator-session). Review the [trust and recovery instructions](../administration/community-extensions.md) before installation. Code can execute in the API, in browsers or inside containers with the approved access.

| Command                          | Effect                                                                                                                                                                   |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ext browse`                     | Search the catalog with `--query`, `--trust` or `--type`. Check revocations and stale warnings.                                                                          |
| `ext list`                       | Inspect installed versions, advisories and available updates.                                                                                                            |
| `ext preview <idOrUrl>`          | Review code, grants, ports, settings and the confirmation fingerprint. Preview can fetch and stage repositories.                                                         |
| `ext install <idOrUrl>`          | Install from the catalog or manifest URL. Supply the reviewed `--confirmation <fingerprint>`.                                                                            |
| `ext update <id>`                | Review with `ext preview <id>` and pass `--confirmation <fingerprint>` for every update. The command backs up first and stops before replacing components if that fails. |
| `ext disable <id>`               | Stop the extension's services and exclude its integrations. Run it again to finish a disable that stopped half way.                                                      |
| `ext enable <id>`                | Enable a compatible extension. An active critical advisory covering that version blocks enabling it.                                                                     |
| `ext prereleases <id> <on\|off>` | Choose whether the catalog offers prereleases.                                                                                                                           |
| `ext settings <id>`              | Change host-managed settings with `--set` or `--set-file`. Edit integration-only values in Admin.                                                                        |
| `ext remove <id>`                | Uninstall and keep settings, credentials, names and data. Earlier backups and audit records remain.                                                                      |
| `ext retained`                   | Identify data kept from uninstalled extensions.                                                                                                                          |
| `ext purge <id>`                 | Permanently delete retained data. Requires interactive confirmation or `--yes`.                                                                                          |
| `ext recover <id>`               | Resume a pending change on the host. Use the extension ID.                                                                                                               |
| `ext disable <id> --offline`     | Disable through PostgreSQL and stop verified services. Restart the API to unload code. See [safe mode](../administration/safe-mode.md).                                  |

Use `--set <key>=<value>` for ordinary settings and `--set-file <key>=<path>` for secrets. One value can come from standard input with `--set-file <key>=-`. The launcher mounts the instance directory and the working directory. Keep session and secret files private.

Wait for the command to finish. Restart any serve-only API processes. To remove a named dependency that blocks a pending disable or removal, use `ext disable <id> --deselect <root>`. Review the [disable and recovery instructions](../administration/community-extensions.md#disabling-and-enabling) first.

## `integrations`

Use these commands for individual integration artifacts. Manage components installed by an extension through [the store](#extensions).

| Command                         | Effect                                                                                                                         |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `integrations scaffold <id>`    | In a checkout, create a [built-in integration](./writing-an-integration.md) with `--domain <domain>`, then run `pnpm install`. |
| `integrations list`             | List community integrations in a checkout. Use `--include-built-in` to include the bundled set.                                |
| `integrations validate [id]`    | Check one or all manifests in a checkout.                                                                                      |
| `integrations package <source>` | Write a validated archive using `--out <file>` and print its SHA-256.                                                          |
| `integrations install [source]` | Install trusted local or Git code (`--ref`) or a reviewed archive (`--artifact --sha256 <hash>`).                              |
| `integrations remove <id>`      | Remove a manually installed integration.                                                                                       |

The host installs and removes standalone integrations locally. Use **Admin → Extensions → Local integrations** for the installed inventory. [Review the archive](../administration/community-extensions.md#standalone-integrations) before installing it and restart the API after changing a standalone integration. The [integration contract](./integration-system.md) explains what runs with server or browser privileges.

## External authoring commands {/* #openmapx-ext-scaffold */}

The separate `openmapx-ext` CLI scaffolds and validates projects outside this checkout. `openmapx-ext check-install <archive>` checks an integration archive against its bundled installer in a temporary directory. It does not run code or prove that a particular host accepts it. See [Build an external extension](./building-an-external-extension.md).

## `users`

Manage user accounts directly against the PostGIS database (the commands run `psql` inside the `postgis` container, so the stack must be up). Use them to bootstrap the first administrator before email delivery is configured.

| Command                          | Description                                                                                                                  |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `users list`                     | List registered users (id, email, name, role).                                                                               |
| `users promote <email>`          | Promote a user to admin by email.                                                                                            |
| `users demote <email>`           | Remove the admin role from a user and sign them out everywhere.                                                              |
| `users verify <email>`           | Mark a user's email as verified to unblock sign-in when SMTP isn't set up yet.                                               |
| `users reset-two-factor <email>` | Turn two-factor authentication off for a user who lost the authenticator and the backup codes, and sign them out everywhere. |

The user must have signed up through the web UI first; these commands update an existing row rather than creating one.

## `backup`

Create, list, verify, restore, prune, and delete on-disk backups of service volumes under `infra/docker/backups/`. See [Backup and restore](../administration/backup-and-restore.md) for what's included and the restore prerequisites and recovery procedure.

| Command                       | Description                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `backup create`               | Create an instance backup with the recovery kit and extension state. Specifying `--services <ids...>` creates only a partial backup. The store holds at most 512 backups.                                                                                                                                                                                                                                |
| `backup run-due`              | Take the due [daily backup](../administration/backup-and-restore.md#scheduled-backups), delete local backups that have expired or exceed the count to keep, and run the weekly restore test. Run every five minutes on the host as the deployment account.                                                                                                                                               |
| `backup list`                 | Show backups, their scope and recorded checks. Use `--json` for corruption and import leftovers.                                                                                                                                                                                                                                                                                                         |
| `backup verify <name>`        | Check files and the recovery kit against the manifest. Use `--restore-test` separately to test the database dump in a temporary container.                                                                                                                                                                                                                                                               |
| `backup restore <name> --yes` | Replace live data from a backup. Flags: `--services <ids...>` restricts to a subset; `--stop-running` stops target services and every service that uses a restored database; `--leave-stopped` leaves those clients stopped afterwards, also when their own volumes were restored. Database restores keep object owners and grants and the live database's owner; the database roles must already exist. |
| `backup prune --yes`          | Delete backups older than the retention period and remove import leftovers. Flag: `--retention-days <days>` (defaults to `RETENTION_BACKUP_DAYS`, itself 30). Exits with status 1, naming each entry it could not read or delete, after pruning the others; the outcome is recorded as the last prune.                                                                                                   |
| `backup export <name>`        | Write an encrypted file using `--out <file>`. First [set the public recipients](../administration/backup-and-restore.md#encryption) in `infra/docker/.env`. The command refuses to overwrite a file.                                                                                                                                                                                                     |
| `backup import <file>`        | Verify and import a portable file. Use `--identity <file>` for encrypted input. A present sidecar must be valid. Expired backups and duplicate names are refused.                                                                                                                                                                                                                                        |
| `backup delete <name> --yes`  | Delete a backup directory.                                                                                                                                                                                                                                                                                                                                                                               |

For `backup verify <name> --restore-test`, exit 0 means the database loaded. Exit 1 means failure or a skipped test, 75 means a restore or another test holds the lock and 130 means interruption. An interrupted test does not record a result. Check disk space and the availability of the pinned database image.

`backup replay-erasures` completes a restore with a pending erasure marker. It stops the API and Data Manager and leaves them stopped. Follow [erasure replay recovery](../administration/backup-and-restore.md#if-erasure-replay-stops) before restarting either service.

`backup restore-instance <name>` rebuilds on a fresh host using the backup's release. Use `--resume` for the same interrupted restore, `--local-release` for a compatible locally built checkout and `--release-repository` for an independently verified custom registry. Inspect the final checks even when the restore completes. See [Rebuild on a new host](../administration/rebuild-instance.md).

## `cache`

`cache list` counts the keys of each namespace. `cache clear <target>` deletes the keys of a namespace or key pattern, and `--dry-run` only counts them. **`cache clear --all` flushes the entire database**, including keys outside OpenMapX cache prefixes. To clear only cached results, use [System → Cache](../administration/admin-panel.md#clear-stale-cached-results).

The commands run in the `redis` container and sign in with the password file mounted there. Clearing the cache leaves provider quotas and cooldowns in `redis-control` intact.

## `check`

```bash
openmapx check
```

Inspect service status, run HTTP probes on the Compose network and check storage space, inodes and log rotation. Use `--no-probe` to skip HTTP checks. Storage and logging warnings alone do not fail the command. A stopped, unhealthy or restarting service, a failed probe or invalid Compose output returns a nonzero exit code.

The command lists every service of the applied selection and names those that are not running, including services that were never started. A stopped service does not count as a problem while another operation such as a backup holds it, if it runs only when needed (`motis-staging`) or if it finished successfully and has no restart policy that starts it again. To retire a service for good, [remove it from the selection](../install/managing-services.md#service-selection).

**For automation**, `openmapx check --json` exits 0 even if a check fails. Inspect the `checks` array for `status` values of `pass`, `warn` or `fail`. Each item has an `id`, a message of up to 500 characters and an optional `service`. Warnings and errors go to stderr. Exit code 2 means the CLI could not list containers. **System → Health → Run checks** shows the redacted results.

## `attention`

```bash
openmapx attention --session-file update-work/admin-session --json
```

Use an [administrator session](#administrator-session) to read `GET /api/admin/attention`. The command returns an `items` array. Omit `--json` for a table ordered by severity. Some items remain after acknowledgement until their cause clears. Exit code 1 indicates a refused session file or an API error.

## `launcher`

```bash
openmapx launcher print
```

Print the launcher for this release. The command needs the image of the current launcher or an explicit `--image <reference@sha256:…>` for bootstrapping. `launcher install <path>` replaces a writable launcher in the instance or working directory in one rename. To install it system-wide, [replace the launcher from the host](../install/upgrading.md#replacing-the-openmapx-launcher).

Run as the owner of `infra/docker/state` or, before it exists, the instance directory. The launcher refuses other accounts except root. An instance names the image that gets access to the Docker socket, so root can take the instance from the working directory only if its directories belong to root or to the account that called `sudo` and are not writable by everyone. Set `OPENMAPX_ROOT_DIR` to use an instance of another account you trust. An incompatible interface version prints replacement instructions. The launcher's `--release` option uses `openmapx release cli-image <selector>` to resolve and pull the CLI image by digest.

## `init`

```bash
openmapx init .
```

Use an existing private directory owned by the non-root deployment account. Choose a [simple absolute path](../install/requirements.md#host-access) without whitespace or shell punctuation.

`init` creates `state`, `data`, `secrets`, `backups`, `overrides` and `catalog-pins` under `infra/docker/`. It restricts `state` and `secrets` to mode `0700` and creates `.env` with mode `0600`. It sets `OPENMAPX_HOST_DIR`, `UID`, and `GID` from the directory. It refuses to overwrite an existing `.env`. [Configure the secrets](../install/getting-started.md#2-configure-the-instance) before rendering.

Use `--guided` at a terminal to [choose providers](../install/configuration.md#initial-provider-choices). For a script, pass the choices directly. The following example previews a map with online tiles and the recommended online services, without search, routing or the monthly landmark download. Use `--online none` to leave these services off. Without `--online` nothing is switched on and you can choose later in Admin.

```bash
openmapx init . --map openfreemap --search later --routing later --online recommended --no-notable-places --dry-run
```

Remove `--dry-run` to create the instance. Provider setup requires a fresh directory without `infra/docker`. A plain `init .` skips provider setup.

For a country index and local routing, replace `ad` and `europe/andorra` with your country and region. **Both commands read catalogue metadata from GitHub Container Registry.** Check the download size and peak space for updates before allowing the transfer.

```bash
openmapx init . --map openfreemap --search ad --routing local --region europe/andorra --dry-run
openmapx init . --map openfreemap --search ad --routing local --region europe/andorra --download-tachyon
```

Only `--download-tachyon` authorizes the scripted index transfer. Build the [routing graph](../guides/routing-engines.md#valhalla) after startup. If setup wrote `.env` before the download failed, [resume the transfer](../install/configuration.md#resume-an-interrupted-index-download).

For a [fresh-host recovery](../administration/rebuild-instance.md), `init . --no-env` creates only the directories.

## `transitous`

Manage the paired [Transitous](https://github.com/public-transport/transitous), Transitland Atlas and MobilityData GBFS catalog pins used by the data-manager. The managed pair is selected atomically under `infra/docker/catalog-pins/`. Data Manager is the only writer while the instance runs: it selects the release's pair in an empty store, keeps proposals there and selects an activated pair.

| Command           | Description                                                                                                                                                      |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `transitous show` | Print the currently selected pair, including its generation ID.                                                                                                  |
| `transitous bump` | Ask the installed data-manager to resolve a paired proposal. Flags: `--yes` (skip confirmation), `--branch <name>` (default `main`). Active pins stay unchanged. |

A manual or scheduled bump only creates a proposal. Review the [catalog pins](../guides/transit-engines.md#catalog-pins), validate the inactive slot and approve the exact changes before activation. Verify the selected pair with `transitous show`.
