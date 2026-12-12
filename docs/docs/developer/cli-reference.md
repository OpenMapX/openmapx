---
title: CLI reference
description: Commands and authentication for service management, data jobs, extensions, backups, and catalog pins.
sidebar_position: 8
---

# CLI reference

On a production host, run the CLI through the `openmapx` launcher, in the
instance directory or below it:

```bash
openmapx <command> [args]
openmapx --help
openmapx ext install --help
```

The launcher runs the CLI of the ops-agent image that the current
configuration generation names, in a container that mounts the Docker socket,
the instance directory and the working directory, as the owner of
`infra/docker/state`; see [`launcher`](#launcher) and [`init`](#init) for
installing it and creating the instance directory. Because the image follows
the current generation, an update, revert or rollback changes the CLI with it.
`openmapx --release <version|digest> <command>` runs the command with the CLI
of another release instead.

In a development checkout, run the CLI from the repository root as
`pnpm openmapx <command>`. The root script invokes the TypeScript sources
through `tsx`; no separate CLI build is required. Development
(`OPENMAPX_RELEASE=local`), `integrations scaffold` and building images need a
checkout.

The CLI loads `infra/docker/.env` when it exists. Values already exported in the
shell take precedence for the CLI itself, which warns when one differs from
`.env`, but Compose interpolates only `infra/docker/.env`: put stack settings
there, not in the shell.

The launcher passes none of the shell's variables into the CLI's container. It
reads three itself: `OPENMAPX_ROOT_DIR` names the instance directory when the
working directory is not inside it (otherwise the launcher uses the nearest
directory upward that holds `infra/docker`), and `DOCKER_HOST` or
`DOCKER_CONTEXT` naming a daemon other than `/var/run/docker.sock` is refused.
Into the container it sets exactly these: `OPENMAPX_ROOT_DIR` (the resolved
instance directory, also the container's working directory),
`OPENMAPX_LAUNCHER_VERSION`, `OPENMAPX_LAUNCHER_IMAGE` (the image it started),
`INIT_CWD` (the working directory, against which relative paths resolve, unless
it cannot be mounted) and, with `--release`, `OPENMAPX_LAUNCHER_RELEASE`.

For complete workflows, see [Managing services](../install/managing-services.md),
[Preparing data](../install/preparing-data.md), and
[Backup and restore](../administration/backup-and-restore.md).

## Notation

In the synopses below, `<arg>` is a required positional argument, `[arg]` is
optional, and `<arg...>` (or `[arg...]`) takes one or more values. Flags are
shown with their long form. Watch the difference in how the region is passed:
the `data` commands take it as a **positional** argument
(`data download osm europe/germany`), while the `services` build commands take it
as a **flag** (`services build osrm --region europe/germany`).

## Environment

A few environment variables (read from `infra/docker/.env`, and in a
development checkout also from your shell) change where the CLI points and how
it authenticates:

| Variable                    | Default                 | Used by                                                                                                      |
| --------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------ |
| `DOMAIN`                    | `localhost`             | the public domain baked into renders, and the admin API origin `https://DOMAIN` that `update` and `ext` call |
| `DATA_MANAGER_URL`          | `http://localhost:4000` | the `data` commands                                                                                          |
| `OPENMAPX_REGION`           | (unset)                 | fallback region for `data` downloads/builds                                                                  |
| `OPENMAPX_ENABLED_SERVICES` | (unset)                 | overrides the persisted service selection                                                                    |
| `OPENMAPX_ROOT_DIR`         | (nearest instance)      | the instance directory, read from the shell by the launcher (see above) and in a development checkout        |

The `data` commands authenticate to the data-manager with the host CLI's own
token, read from `infra/docker/secrets/data-manager-host-cli-token`. Commands
the operations agent runs for the admin panel use the agent's token instead.

`update check`, `update apply`, `system converge`, `system diagnostics` (without `--offline`), `attention` and the `ext` commands act as the operator's own administrator
session. Each takes `--session-file <path>`: a private file (owned by you, mode
`0600`, one link) that contains only a signed-in full administrator's Better
Auth session cookie (`better-auth.session_token=…` or its `__Secure-` variant).
The CLI never discovers browser cookies or creates a session. It sends the
cookie only to the HTTPS API origin, `https://DOMAIN` unless `--api-origin`
names another, and refuses redirects; `--allow-loopback-http` permits plain
HTTP to a loopback origin for development only. The CLI sends the API origin as
the request's `Origin`, so a changing request (such as `ext preview`, `ext
install` or `update apply`) is refused with `403` unless that origin is listed
in the API's `CORS_ORIGIN`. A production deployment lists `https://DOMAIN`; the
development example in `apps/api/.env.example` lists `http://127.0.0.1:3001`,
so use `--api-origin http://127.0.0.1:3001` there. Data-manager commands send the
configured bearer token. See [Host CLI access](../administration/admin-panel.md#host-cli-access).

## `services`

Discover, inspect, select, build, and run the backend services that make up a
deployment. The selection, preset, build, and lifecycle semantics are documented
in full under [Managing services](../install/managing-services.md).

| Command                     | Description                                                                                                                                                                                                                                                                                                                                                                |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `services list`             | List discovered services as a table. Filters: `--capability <cap>`, `--quality <built-in\|community>`, `--enabled`.                                                                                                                                                                                                                                                        |
| `services get <id>`         | Print one service's full manifest as JSON.                                                                                                                                                                                                                                                                                                                                 |
| `services selected`         | Show the requested roots and the effective set after dependency expansion.                                                                                                                                                                                                                                                                                                 |
| `services enable <ids...>`  | Persistently add root services to `infra/docker/state/ops-agent/service-selection.json`.                                                                                                                                                                                                                                                                                   |
| `services disable <ids...>` | Persistently remove root services from the selection file.                                                                                                                                                                                                                                                                                                                 |
| `services build <ids...>`   | Build prepared artifacts for the named services, then re-render and re-link. Flags: `--region <region>`, `--continue-on-error`. MOTIS has no build; `data sync` prepares it.                                                                                                                                                                                               |
| `services build-all`        | Build every service that declares a build, in order. Flags: `--region <region>`, `--fail-fast`.                                                                                                                                                                                                                                                                            |
| `services start [ids...]`   | Render, apply hardlinks, start the dependencies without replacing them (`up -d --wait --no-recreate`), then `docker compose up -d --no-deps` the named services. Flag: `--preset <names>`.                                                                                                                                                                                 |
| `services stop [ids...]`    | `docker compose stop` the named services. Refused while another operation holds one of them. Flag: `--preset <names>`.                                                                                                                                                                                                                                                     |
| `services restart [ids...]` | In-place reboot (`docker compose restart`); does **not** re-render. Refused while another operation holds one of the services. Flag: `--preset <names>`.                                                                                                                                                                                                                   |
| `services update [ids...]`  | Re-render, link, pull, start dependencies without replacing them, then replace the named services (`up -d --force-recreate --no-deps`). With `api`, it first stops `api` and migrates in a one-off container, which may start or replace the API's dependencies. Flag: `--preset <names>`. For app releases, follow the procedure in [Upgrading](../install/upgrading.md). |
| `services status [id]`      | Container status table for one or all services (`docker compose ps`).                                                                                                                                                                                                                                                                                                      |
| `services logs <id>`        | Stream service logs. Flags: `--tail <n>` (default `100`), `--follow`.                                                                                                                                                                                                                                                                                                      |
| `services capabilities`     | Inventory the capability and data-type vocabulary across the registry. Flag: `--unrecognised`.                                                                                                                                                                                                                                                                             |

`services enable` / `disable` refuse to edit the selection file when
`OPENMAPX_ENABLED_SERVICES` is set, so the source of truth stays unambiguous.
`--preset` expands a named bundle (`app`, `proxy`, `dev`, `routing`, `transit`,
`pelias`, `nominatim`, `photon`, `overpass`, `regol-server`, `tiles`, `martin`); presets compose
and mix freely with explicit ids — see the
[preset table](../install/managing-services.md#presets).

## `compose`

Render and operate the generated Docker Compose stack. OpenMapX keeps no
hand-written compose file — the renderer derives it from the enabled manifests.

| Command                         | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `compose render`                | The launcher requires a pinned release and matching image. Apply the selection as a new configuration generation: compose file and hardlink plan from the manifests, with the settings and credentials the admin panel last applied. Generates any missing platform secret files in `infra/docker/secrets/`, among them the API's and data-manager's database passwords and the data-manager caller tokens. Flags: `--domain <d>` (default `$DOMAIN`), `--services <ids>`, `--preset <names>`.                                                                                                                                                                                                 |
| `compose up`                    | Render, apply hardlinks, then `docker compose up -d` the whole selection. When the applied configuration pins no release, it first pins the release the configured selection resolves to; existing pins are kept. Flags: `--domain <d>`, `--services <ids>`, `--preset <names>`.                                                                                                                                                                                                                                                                                                                                                                                                               |
| `compose release`               | Resolve `OPENMAPX_RELEASE` (stable, preview, main, exact version/digest; default: stable) and render a new configuration generation that pins the five product images: API, web, data-manager, ops-agent and Transitous runner. `--check` validates and caches metadata without changing pins or running services. Bare selection requires the applied digest or, after clearing, the digest that was cleared. Bootstrap must match any existing Data Manager. `--status` shows the applied configuration's pins without registry access. Only a checkout can use `--clear`, and only when Data Manager is not running the pinned image. `OPENMAPX_RELEASE=local` disables release resolution. |
| `compose down`                  | Stop the stack (`docker compose down`). Flag: `--volumes` removes named volumes (**destructive**).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `compose pull [ids...]`         | Pull the selected images (no args pulls all services); for product services, pin a coherent release first when the applied configuration pins none. For core OpenMapX app releases, use the aggregate release-manifest procedure in [Upgrading](../install/upgrading.md).                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `compose rotate-redis-password` | Replace the password and reconcile its ACL while Redis clients are stopped. Each file is replaced atomically; the pair is not one transaction. Flag: `--confirm-clients-stopped`. Follow the [rotation procedure](https://github.com/OpenMapX/openmapx/blob/main/infra/docker/secrets/README.md#redis-password-and-redis-aclconf-generated).                                                                                                                                                                                                                                                                                                                                                   |

The default selection `stable` fails, without falling back to a faster channel,
while no stable release has been published. `preview` follows named prereleases.
An instance that tracks `main` sets `OPENMAPX_RELEASE=main` in `infra/docker/.env`.

For the difference between `services start` (a subset) and `compose up` (the
whole stack), and how `--services` overrides the persisted selection for a single
render, see [Rendering the stack](../install/managing-services.md#rendering-the-stack).

`compose up` applies the applied generation's hardlink plan through
data-manager's `/link` route. Data-manager links and prunes inside its own
container as a data job named by the generation, so no configuration change or
other data job runs meanwhile; the same plan again links nothing new. With
nothing to link or prune, data-manager is not asked. While a configuration change
or another data job runs, data-manager answers busy: `compose up` warns and starts
the stack anyway, and `data link` applies the plan once that job has finished.

## `update`

Check and apply OpenMapX releases as the administrator, and finish or revert an
open update from the host. `update status`, `update finish` and `update revert`
need no API, so they also work when the new release's API does not start.

- `update check`: run the admin panel's update check through the API and print
  the release it found, its manifest digest and the `update apply` command for
  it. Takes the administrator session options of the
  [Environment](#environment) section.
- `update apply`: apply an already checked release through the admin panel's
  update job, which downloads it, takes the pre-update backup and applies it.
  Requires `--release-id`, `--digest`, `--session-file` and a new private
  `--receipt`. `--no-backup` declines the backup, as in the admin panel;
  `--resume` sends the receipt's request again with its key and observes its
  job. `--api-origin` defaults to `https://DOMAIN`. A receipt that `system
update` of an earlier release wrote cannot be resumed. See
  [Upgrading](../install/upgrading.md#2-apply-the-release) for private
  session-file and recovery requirements.
- `update status`: print the open update: its releases, outcome and phase, the
  failed service with the helper's message, the backup a revert returns to with
  its time, every lease of another operation with its `control resolve`
  command, whether an operations agent container exists, and the two commands
  below.
- `update finish`: finish the open update with the new release's code: make its
  configuration current, migrate when the database is behind, and replace and
  watch the services it still has to replace.
- `update revert [--yes]`: return to the release before the open update: make
  the configuration it started from current, restore the database from its
  pre-update backup, then recreate and watch the services. Pulls the missing
  images of that configuration first, and refuses when the backup is missing,
  expired, or of another release or configuration. When resuming from
  `revert-engines` or `revert-restore`, expiry alone does not block the
  required restore. Asks first, naming the
  backup's time and any change to `.env` since that configuration, unless
  `--yes`.

`update finish` and `update revert` run the new release's update helper in the
command's own process, under a host lease on every registered service for up to
24 hours, and write an attempt file that names the launcher container they run
in. Under the launcher, a command started from another release runs itself again
in the new release's image first; from a checkout it runs the checkout's helper
and says so. When the operations agent container is missing or not running,
they start the agent from the current configuration first, so that it settles
the maintenance it holds for the update. They wait while a helper or an
operation of the agent still works on the update, naming what they wait for
with its `update status` and `control resolve` commands, and exit 0 once the
update is closed, also when it closed while they waited. The wait is bounded:
they exit 1 with the lease and its `control resolve --op <key>` command when a
lease of the update stays held ten minutes after its last helper ended, and
when a helper still runs ten minutes past its attempt's deadline. A killed `update finish` or `update
revert` leaves its lease held: the next one takes it over once the launcher
container it named no longer runs. One started outside the launcher names no
container, so the next command prints the `openmapx control resolve --op <key>
--as failed` command to run once no other `openmapx` command runs on the host.

While an update runs or is open, every host command that changes the
configuration, or the backups and data an update returns to, exits 1 before it
changes anything, naming the update and `update status`, `update finish` and
`update revert`; also when the update records cannot be read. These are
`compose render`, `up`, `pull` and `release` (not with `--status` or
`--check`), `control rollback`, `services enable`, `disable`, `start`,
`update`, `build` and `build-all`, `integrations install` and `remove`, `data
import`, `update` and `link`, and `backup restore`, `delete` and `prune`.
Commands that go through the API (`update apply`, `system converge`, `ext`) are
refused by the API. The operations agent's own fixed commands are fenced by the
agent.

## `system`

- `system converge`: run the admin panel's converge through the API and print
  what it did. It applies the current configuration without changes and
  recreates the services whose container drifted from it: running ones, and
  ones that restart or were created without starting, as a configuration that
  crashes them does. It prints each service it leaves alone, with the reason:
  one without a container or with a stopped or paused one is not started, one
  whose drift cannot be read is not recreated, and a protected service (the
  database, Redis, web, API, Traefik, the operations agent) or data-manager is
  replaced only while its container runs. data-manager coordinates the
  maintenance that recreates the others, so while other services drift too it
  is deferred: run `openmapx system converge` again once the first one ended to
  recreate it alone. The converge also applies the data links the last update
  still owes, which `update finish` names when it leaves them owed; when the
  current configuration links nothing, nothing is sent to data-manager and the
  links already in place stay. When whether links are owed cannot be read, it
  says so instead of reporting them applied. Refused while an update is open or
  another maintenance runs. Takes the administrator session options of the
  [Environment](#environment) section. Drift compares each container's Compose
  configuration hash with the one the operations agent's Docker Compose
  computes. The agent image pins its Compose version; a release that changes it
  may compute other hashes, so every service can read as drifted once after
  such an update until a converge recreates them. Its release note says so.
- `system diagnostics [--out <file>] [--offline]`: create the support report.
  Without `--offline` it starts the admin panel's report job through the API
  as the administrator session (the options of the [Environment](#environment)
  section), waits up to 10 minutes, downloads the report through the audited
  download and writes it. With `--offline` it needs no session, API or
  database: it reads the containers' state, health, restarts and start time,
  `docker stats`, storage, the checks of `openmapx check` without deep probes,
  the log tails of failing services and the last update on the host, and
  builds the same filtered report. The instance section (release and images),
  attention, jobs, extensions and backups need the API and read as
  unavailable; `--offline` refuses the session options. It redacts the
  `DOMAIN` of `infra/docker/.env`, even one the shell sets differently, and
  writes nothing when that file exists but cannot be read. Either way the file
  (default `./openmapx-diagnostics-<UTC time>.json`) is written with mode
  `0600` and never overwrites an existing one; the online report is written as
  the API stored it. It is filtered for secrets and personal data; read it
  before you share it.

## `control`

The operator exit for the update system. Host only: it reads and writes the
operations agent's lease store under `infra/docker/state/ops-agent`. Every clear,
resolve, rollback and safe-mode change is appended to `control-audit.jsonl` there
and printed.

| Command                                             | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `control status`                                    | Show one line naming the open update, if any, then the held leases with their owner, targets and children, the agent operations without a final outcome (except those an operator resolved or cleared), and the holders of the writer, lease store, backup store and restore-test locks.                                                                                                                                                                                                                                                                                                                                                               |
| `control resolve --op <key> --as committed\|failed` | Record the outcome of an operation whose outcome is unknown and release its lease. Prints what Docker reports for the held services first. Resolving a configuration maintenance also settles Data Manager's configuration fence, also after a clear, with the outcome the agent's record already fixed if it has one; it is refused while the agent still drives that maintenance (preparing, prepared or applying). Refuses a lease Data Manager owns: Data Manager settles its own jobs when it starts and during recovery, and `control clear` is the explicit release.                                                                            |
| `control clear --op <key>`                          | Drop the lease of an operation whose holder is gone. A cleared configuration maintenance leaves the fence prepared until `control resolve`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `control clear --lock <name>`                       | Remove a lock (`writer`, `leases`, `backups` or `restore-test`, or the name a busy message prints, including an update receipt's lock path) whose holder cannot be proved gone, and a reclaim guard a dead reclaimer left beside it. Check that the holder has exited first: on macOS, and for a host CLI holder seen from a container, a dead holder is not reclaimed automatically.                                                                                                                                                                                                                                                                  |
| `control rollback [--yes]`                          | Make the newest retained configuration that pins an older release current again without rendering, after pulling its missing images. Recreate every service whose container differs from it, or whose drift cannot be read, agent first, with `--pull never`. Restores its selection and routes, not `.env` (it warns with variable names). Refuses if the target is missing, the schema is newer than its migration head or a cluster exceeds its PostgreSQL major. Reverts later configuration changes. Unselected services keep running. Failures after the pointer moves keep services held for `control resolve`. Without `--yes`: only the plan. |
| `control safe-mode on\|off`                         | Start the API without installed extensions, or with them again ([Safe mode and recovery](../administration/safe-mode.md)). Writes or removes `infra/docker/data/api-runtime/safe-mode.json` first (`off` also clears the crashes counted in the boot marker beside it), then restarts the running `api` container under a lease on `api`; a held `api` service prints its holder and exits 1, and the file still applies at the next start. Needs no API. `off` exits 1 while `OPENMAPX_SAFE_MODE=1` is set, which the file cannot override.                                                                                                           |

## `data`

Download source data, build prepared artifacts, and keep consumer directories
linked to producer data through the data-manager. The full workflow — regions,
hardlinks, authenticated feeds — lives in
[Preparing data](../install/preparing-data.md).

| Command                            | Description                                                                                                                                                                                                                                                                      |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `data download <kind> [region]`    | Download source data. `kind` is `osm` (takes `[region]`), `fonts`, or `gtfs`. The `gtfs` spelling starts the same transactional sync as `data sync`; its only feed flag is `--countries <list>`.                                                                                 |
| `data convert <kind> [region]`     | Derive a secondary format from a download. `kind` is `overpass` (OSM PBF → bzip2).                                                                                                                                                                                               |
| `data update [region]`             | Run the full refresh: download OSM, transactionally sync transit sources, download glyph fonts, build artifacts, render, and link. Flags: `--countries <list>`, `--fail-fast`.                                                                                                   |
| `data sync`                        | Queue a transactional transit-source sync. Flag: `--countries <list>`. The command returns a job id; promotion changes the active set only after the candidate passes.                                                                                                           |
| `data source list`                 | List requested and active transit sources together with origin, region, and lifecycle state.                                                                                                                                                                                     |
| `data source add <url>`            | Add an operator source and queue a sync. Required: `--name`, `--region`, `--attribution`, plus `--license-spdx` or `--license-url`.                                                                                                                                              |
| `data source remove <sourceId>`    | Remove an operator source's saved metadata and queue a sync. Catalog sources cannot be removed.                                                                                                                                                                                  |
| `data source disable <sourceId>`   | Reversibly disable a catalog or operator source and queue a sync; its metadata is retained.                                                                                                                                                                                      |
| `data source enable <sourceId>`    | Re-enable a disabled catalog source and queue a sync.                                                                                                                                                                                                                            |
| `data export <service> <bundle>`   | Write a built artifact (`tileserver`, `osrm`, `otp`, `pelias`, `motis`) and its checksummed manifest as a tar bundle. `-` streams to stdout.                                                                                                                                     |
| `data import <bundle>`             | Verify a bundle from `data export` (`-` reads stdin), check its runtime images match this host, journal-publish it and apply the current generation's hardlinks without rendering or starting consumers.                                                                         |
| `data link`                        | Re-render the hardlink plan from the current selection, then apply and prune it.                                                                                                                                                                                                 |
| `data status`                      | Show the data-manager's tracked dataset inventory. Flag: `--offline` scans `infra/docker/data` directly.                                                                                                                                                                         |
| `data clean <target>`              | Remove local data for one type alias (e.g. `osm`, `gtfs`, `fonts`, `osrm-graph`) or `all`.                                                                                                                                                                                       |
| `data generate-api-keys`           | Write the Transitous API-key template to `infra/docker/secrets/transitous-api-keys/api-keys.json`, preserving existing values and orphaned keys from the exact cached pins. Flags: `--proposal <id>`, `--output <path>`. No upstream acquisition or mutable repository override. |
| `data overture-sync [region]`      | Run the release-pinned regional refresh: pull and atomic ingest, then start the independently retryable OSM↔GERS link rebuild.                                                                                                                                                   |
| `data overture-pull [region]`      | Resolve exact Overture Places assets through STAC, pull a regional Parquet snapshot, and write its validated release contract.                                                                                                                                                   |
| `data overture-ingest [region]`    | Verify and ingest the newest completed local regional Places snapshot into PostGIS. Pull a partition first; recovery does not discover a different upstream release.                                                                                                             |
| `data overture-conflate [region]`  | Resume the installed release's durable extraction, scoring, exact assignment, or publication phase. Flag: `--restart` deliberately discards saved phases and starts from extraction.                                                                                             |
| `data overture-status`             | Show the installed release, durable phase, cursors, counts, timings, heartbeat age, and last error.                                                                                                                                                                              |
| `data overture-extract [region]`   | Stream OSM POIs from the local PBF and atomically replace `overture_places.osm_pois` (diagnostic/manual use).                                                                                                                                                                    |
| `data search-index build [region]` | Stream the selected OSM PBF into a staged alias/reference/acronym index, validate it, and publish it atomically.                                                                                                                                                                 |
| `data search-index status`         | Show the active index region, health/staleness, epoch, row counts, fingerprints, timestamps, and last build error.                                                                                                                                                               |
| `data notable-places build`        | Fetch the places many Wikipedias cover from Wikidata and publish them atomically for search ranking.                                                                                                                                                                             |
| `data notable-places status`       | Show the published notable-places snapshot: counts, sitelink threshold, source endpoint, epoch, and last error.                                                                                                                                                                  |

`data link`, `services build`, `services start` and `services update` use the
same `/link` route as `compose up`; a build's artifacts are complete by then.
They fail instead of warning while data-manager is busy. A command that holds a
lease on its services sends the plan under that lease, so data-manager does not
need one of its own.

`data download osm`, `data convert`, and `data update` fall back to
`$OPENMAPX_REGION` when you omit the region; without either, the region-bearing
commands error out asking for one. Regions use Geofabrik's path naming
(`europe/germany`, `north-america/us/california`, or `planet`).

The search-index build requires the region's PBF to be registered with the
data-manager first. It supports one active region (or `planet`) and never runs
implicitly during API startup. Downloading a newer PBF marks the published
index stale; run the build command again when you are ready to pay the CPU,
database, and temporary-disk cost.

## `extensions`

Browse and manage extensions whose integrations can carry backend and UI code,
alongside container services. Integration code has full access to the instance
and its users' data. `ext` is an
alias of `extensions`: `ext list` and `extensions list` are the same command.
These commands use the admin API as the administrator session in
`--session-file`, with `--api-origin` and `--allow-loopback-http` as described
above, except `extensions disable --offline`. See
[Community extensions](../administration/community-extensions.md) for
installation, host-port exposure, and recovery, and
[Safe mode and recovery](../administration/safe-mode.md) for an extension that
stops the API.

| Command                                          | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ext browse`                                     | List catalog entries. Flags: `-q, --query <text>`, `--trust <verified\|community>`, `--type <service\|integration>`. Shows `revoked` in the State column for revoked entries and warns when revocation data is stale.                                                                                                                                                                                                                                                                                                                   |
| `ext list`                                       | List installed extensions and update information. Local inventory remains available when optional catalog enrichment fails; update status can be unavailable.                                                                                                                                                                                                                                                                                                                                                                           |
| `ext retained`                                   | List uninstalled extensions whose data was kept on this server (usable with `ext purge <id>`).                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `ext preview <idOrUrl>`                          | Resolve and inspect the current snapshot: grants and host ports per service, database roles, API/browser code and community-trust notices, required settings, for an update the changes against the installed version, warnings, problems and the confirmation fingerprint. Preview can fetch and stage repositories.                                                                                                                                                                                                                   |
| `ext install <idOrUrl>`                          | Check that the review is still current, then queue installation by catalog ID or `extension.json` URL. Flags: `--confirmation <fingerprint>` (required), `--set <key>=<value>` and `--set-file <key>=<path>` (repeatable).                                                                                                                                                                                                                                                                                                              |
| `ext update <id>`                                | Queue an update from the current catalog entry. Flags: `--confirmation <fingerprint>` (checked against a fresh review; needed when the update asks for anything new), `--set` and `--set-file` as for `install`.                                                                                                                                                                                                                                                                                                                        |
| `ext remove <id> (--keep-data \| --remove-data)` | Queue the uninstall. Its containers and integrations always go. Exactly one flag is required: `--keep-data` keeps its volumes, settings, credentials, database schemas and roles for a later install of the same id (refused while erasure requests for its data are pending), `--remove-data` deletes them, which cannot be undone; backups made earlier and the audit trail stay. `--remove-data` needs `--yes` or a `y` typed at a terminal, and without a terminal it exits 1 without a request. Prints `Remove queued (job <id>).` |
| `ext purge <id>`                                 | Queue deleting the data an uninstalled extension left behind (listed by `ext retained` and under **Data kept from uninstalled extensions** in the store); refused while the extension is installed. Needs `--yes` or a `y` typed at a terminal, as `remove --remove-data` does. Prints `Data removal queued (job <id>).`                                                                                                                                                                                                                |
| `ext enable <id>`                                | Queue enabling a disabled extension. Under a critical security advisory it is refused with `Security advisory: <reason>` and the versions it covers, and the advisory's key; `--acknowledge-advisory <key>` enables it despite that advisory. A key the advisory no longer has is refused the same way, with the current one. Refused for an extension this release cannot run.                                                                                                                                                         |
| `ext disable <id>`                               | Queue disabling an installed extension: its integrations are left out and its services stop. Prints `Disable queued (job <id>).`                                                                                                                                                                                                                                                                                                                                                                                                        |
| `ext prereleases <id> <on\|off>`                 | Offer the extension's pre-release versions in the store, or stop offering them.                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `ext recover <jobId>`                            | Retry the rollback of an extension job that is pending recovery, once what blocked it is resolved: its next run tries at once and the retry schedule starts again (the same action as **Retry recovery** in Activity). Refused for a job that is not pending recovery.                                                                                                                                                                                                                                                                  |
| `extensions disable <id> --offline`              | Host only, without the API and without `--session-file`: mark the installed extension disabled in the database through the PostGIS container, so the API leaves its integrations out at its next start; restart the `api` service afterwards. Stops no container; the API stops them once it runs again. Exits 1 with `No installed extension <id>` for an unknown id and with `The database is not running; use: openmapx control safe-mode on` when PostGIS is down.                                                                  |

`ext list` shows each extension's state: `enabled`, `enabled (advisory)`,
`enabled (advisory acknowledged)`, `disabled`, `disabled (advisory)` or
`disabled (incompatible)`. `ext browse` marks a pre-release version as
`<version> (pre-release)`, shows `revoked` for revoked entries, and reports
`EXTENSION_CATALOG_UNAVAILABLE` when no catalogue can be read.
A refusal prints its code and the platform's reason, such as
`HTTP 409 EXTENSION_ALREADY_ENABLED: "Extension is already enabled"`, and every
refusal exits 1. Install, update, enable, disable, remove and purge honour a
`429` `Retry-After` once (capped at 60 seconds) before retrying once, and
return once the job is queued.
Exit code 0 means the request was accepted, and the job still has to finish; it does not mean
the change succeeded. The commands print the queued job and a reminder to follow it under
Admin → Activity, where its progress and final outcome appear.
While a change of an extension is queued or running, another change of the same extension
(install, update, enable, disable, remove or purge) is refused with `EXTENSION_JOB_ACTIVE`;
wait for the first job to finish. `ext purge` is refused with `EXTENSION_NOT_RETAINED` for
an id of which no data is kept.

An install needs the exact fingerprint of the review you inspected, given with
`--confirmation <fingerprint>`, and each required setting with
`--set <key>=<value>` or `--set-file <key>=<path>`. An update needs it when it
asks for a new grant, host port, required setting or integration, adds code that
runs in the API or the browser to an integration that had none, or comes from a
source of another trust level. An updated snapshot requires a new review. A
preview alone authorizes nothing.

A secret setting is refused with `--set`, since a command line is visible in the
process list and the shell history; pass it with `--set-file <key>=<path>`, or
with `--set-file <key>=-` to read it from standard input (one setting at most).
A file is used as it is, except that exactly one trailing newline (`\n` or
`\r\n`) is removed, and may hold at most 65,536 bytes, the most the longest
value the API accepts can take.

The launcher mounts only the instance directory and the working directory, so
run these from the directory that holds the session file and name the instance
with `OPENMAPX_ROOT_DIR`:

```bash
cd "$HOME/.local/state/openmapx"
OPENMAPX_ROOT_DIR=/srv/openmapx openmapx ext preview <id> --session-file admin-session
OPENMAPX_ROOT_DIR=/srv/openmapx openmapx ext install <id> --confirmation <fingerprint> --set <key>=<value> --set-file <secretKey>=<path> --session-file admin-session
```

Install always checks the fingerprint against a fresh preview before it sends
anything; it does not silently approve ports. When the server refuses a setting,
the command names the setting. A returned job ID means the operation was queued. Check
**Admin → Activity** for completion, failure, and any cleanup work. If a request
times out, the server job may still be running: inspect Activity before retrying.
Do not assume that every failed operation has fully rolled back.

Service components execute container code. Integration artifacts can carry a
backend bundle that runs in the API process with the same access as a built-in
integration. They can also carry browser code: one bundled file at
`dist/web/index.mjs`, declared as `frontend.entry`, which runs in every
visitor's browser and in the mobile app's web view with the page's full access.
Review the source and requested access before installing either component type,
and install only extensions you trust.

## `integrations`

The host-side scaffold, install and package tooling for integrations (distinct from the
`ext` store above) — the CLI is the only place integrations are built and
packaged; external authors use `openmapx-ext` for SDK builds, and the API container
never builds at runtime. The integration model is
documented in [Integration system](./integration-system.md).

| Command                         | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `integrations scaffold <id>`    | Scaffold a new first-party integration under `integrations/<id>` from `integrations/_template/`, substituting the `__ID__`/`__DOMAIN__` tokens. Flag: `--domain <domain>`. Run `pnpm install` afterwards so pnpm picks up the new workspace package. See [Writing an integration](./writing-an-integration.md#quick-start-scaffold).                                                                                                                                                                                                                                                                                                                                                               |
| `integrations list`             | List installed community integrations. Flag: `--include-built-in` also lists the first-party integrations under `integrations/`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `integrations install <source>` | Install an integration from a Git URL, local path, or artifact through the operations agent, which records it. Local and Git sources are packaged on the host first. Flags: `--ref <ref>`, `--artifact`, `--sha256 <hash>`. A declared backend bundle is installed and runs in the API process. A declared browser bundle is installed as well and runs in visitors' browsers; the declaration and `dist/web/index.mjs` must both be present, nothing else may sit below `dist/web/`, the bundle may be at most 16 MiB, and each `messages/<locale>.json` must be a message file the web app can read. Without a running agent (development) it installs directly, and the agent will not load it. |
| `integrations remove <id>`      | Remove a community integration through the operations agent. Only an integration installed with this command, not one an extension installed, can be removed this way. That ownership keeps manual and extension installs from replacing each other; it is not a security boundary.                                                                                                                                                                                                                                                                                                                                                                                                                |
| `integrations validate [id]`    | Validate one integration's manifest, or all if `id` is omitted.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `integrations package <source>` | Create a `.tar.gz` artifact for admin/production installs. Requires `--out <file>`. A declared backend bundle is packaged and runs in the API process once installed. A declared browser bundle is packaged under the same rules as `install` checks; a chunk or source map beside it stops packaging rather than being left behind. Only the declared artifact contract is packaged — source, dotfiles, `.env*`, VCS data, lockfiles, `node_modules/`, and files below `assets/` whose names the archive layout does not admit are never collected.                                                                                                                                               |

After installing or removing an integration, restart `api` so the
integration host picks up the change:
`openmapx services restart api`.

## `openmapx-ext scaffold`

The standalone authoring CLI scaffolds external extension projects with
`openmapx-ext scaffold provider|engine|overlay|integration <id>`. `--out <dir>`
names the parent directory and appends the id; `--directory <dir>` names the
exact target directory instead, and the two cannot be combined. See the
[external extension guide](./building-an-external-extension.md) and the CLI
package README for the generated files.

## `openmapx-ext check-install`

External authors can check a local integration archive before uploading it:

```bash
openmapx-ext check-install ../my-weather.tar.gz
```

The standalone authoring CLI bundles the same host installer, directory
validator and backend import scanner. It installs into a fresh temporary store,
prints a result for each step, and removes that store on success or refusal.
It exits non-zero at the refused step; integrations without a backend report
that the import step is skipped. The archive is unchanged and no bundle code
is imported or executed.

This checks the host contracts bundled with that CLI version. It does not
activate services, run migrations or setup, validate the UI at runtime, check
the target host's existing ids, grants or bindings, or replace administrator
review. Use a CLI matching the intended host and still test in a disposable host.
See the [external extension release steps](./building-an-external-extension.md#release-recipe-with-a-computed-hash).

## `users`

Manage user accounts directly against the PostGIS database (the commands run
`psql` inside the `postgis` container, so the stack must be up). Use them to
bootstrap the first administrator before email delivery is configured.

| Command                 | Description                                                                    |
| ----------------------- | ------------------------------------------------------------------------------ |
| `users list`            | List registered users (id, email, name, role).                                 |
| `users promote <email>` | Promote a user to admin by email.                                              |
| `users demote <email>`  | Remove the admin role from a user.                                             |
| `users verify <email>`  | Mark a user's email as verified — unblocks sign-in when SMTP isn't set up yet. |

The user must have signed up through the web UI first; these commands update an
existing row rather than creating one.

## `backup`

Create, list, verify, restore, prune, and delete on-disk backups of service
volumes under `infra/docker/backups/`. See
[Backup and restore](../administration/backup-and-restore.md) for what's included
and the restore prerequisites and recovery procedure.

| Command                 | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `backup create`         | Back up every backup-enabled service volume. Flags: `--name <name>` (default: ISO timestamp); `--services <ids...>` restricts to a subset of service ids. Without `--services` it is an instance backup, which also holds the recovery kit and the extension state. Refused when the store already holds 512 backups.                                                                                                                                                                                                                                                                                |
| `backup list`           | List existing backups with their creation time, purpose, scope, size and recorded checks. Directories that are not restorable backups (no manifest, an unreadable manifest, or a missing file) and import leftovers are listed after the table. Flag: `--json` prints `{ backups, importLeftovers }`, each backup with `name`, `createdAt`, `expiresAt`, `purpose`, `scope`, `totalBytes`, `release`, `checks` and, for an entry that is not restorable, `corrupt` and `corruptReason`.                                                                                                              |
| `backup verify <name>`  | Re-read every file of a backup against the size and SHA-256 in its manifest, read its recovery kit, and record the result as the backup's integrity check. Exits with status 1, naming each file that does not match, when the backup is not intact. Runs while an update is open. Flag: `--restore-test` instead loads the backup's platform database dump into a throwaway PostgreSQL container and records whether it loads; see below.                                                                                                                                                           |
| `backup restore <name>` | Restore a backup. Flags: `--services <ids...>` restricts to a subset; `--stop-running` stops target services and isolates `api` during an OpenMapX database restore; `--leave-stopped` leaves the database's client services stopped afterwards. Database restores keep object owners and grants and the live database's owner; the database roles must already exist.                                                                                                                                                                                                                               |
| `backup prune`          | Delete backups older than the retention period and remove import leftovers. Flag: `--retention-days <days>` (defaults to `RETENTION_BACKUP_DAYS`, itself 30). Exits with status 1, naming each entry it could not read or delete, after pruning the others; the outcome is recorded as the last prune.                                                                                                                                                                                                                                                                                               |
| `backup export <name>`  | Write a backup as one portable file, the bytes a download from the admin panel serves: encrypted to the applied backup recipients, otherwise plain. Flag: `--out <file>` (required) must not exist; under the launcher it must lie in the instance directory or the current directory. Writes `<file>.partial-<random>`, then renames it, mode `0600`. Holds the store lock throughout, so a scheduled backup that starts meanwhile fails busy.                                                                                                                                                      |
| `backup import <file>`  | Add a portable backup file to the store; `--identity <file>` (an age identity file) opens an encrypted one. Under the launcher both files must lie in the instance directory or the current directory. Members are checked against the manifest while they are extracted into `.import-<random>`; an expired backup or a name already in the store is refused, and earlier import leftovers are removed. Prints the name, creation time, release and whether the file and manifest matched a sidecar. A present sidecar must be readable and valid. Supplying `--identity` requires encrypted input. |
| `backup delete <name>`  | Delete a backup directory.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

`backup list` also lists after the table, as `unsafe_entry`, a symlink or
another entry that is not a directory under a backup's name, as the operations
agent's inventory reports it.

Every `backup` command except `list`, `verify --restore-test`,
`replay-erasures` and `restore-instance` holds the backup-store lock (`infra/docker/backups/.backup-store.lock`) for its whole run, so it never
overlaps another backup command or a backup operation of the operations agent. A
command that finds the lock held waits up to a minute, then fails naming the
holder. `backup list` takes no lock and only reads.

`backup verify <name> --restore-test` is the exception: it takes no backup-store lock, so backups are created while it runs, and holds the restore-test lock (`infra/docker/state/ops-agent/backup-restore-test.lock`) instead. A second restore test, from the host or from the operations agent, is refused at once with exit status 75; `openmapx control status` lists the lock as `restore-test`, and `openmapx control clear --lock restore-test` removes it when its holder has exited. The test is skipped, and recorded as skipped, when three times the dump would leave the Docker filesystem below its warning level. It removes containers and volumes labelled `openmapx.backup-verify` that an interrupted test left, then creates a volume and a container named `openmapx-backup-verify-<random>` from the `postgis` image of the current configuration, with no network, no secrets and a 1 GiB `/dev/shm`, restores the dump with `pg_restore --exit-on-error --no-owner --no-privileges` into an empty database created from `template0`, and removes both again. The container itself never pulls: before it starts, a missing image is pulled when it is the reference the `postgis` service file pins, as before the first configuration records one; an image ID cannot be pulled. When the image is still not present on the host, the test records a failed test saying so and creates nothing. Exit status 0 means the dump loaded; 1 means it did not or the test was skipped; 130 means it was interrupted, in which case nothing is recorded. The result is recorded for the backup and in the list of recent restore tests, a failed test with its cause: the dump did not load, the image is missing, Docker could not run the throwaway database, or the dump does not match its manifest.

`backup replay-erasures` finishes a restore whose erasure replay did not
complete: when the live platform database holds a replay marker, it stops
`api` and `data-manager` under a lease on them and `postgis`, replays the
erasure journal into the database, closes the jobs the restore caught in
progress, clears the marker and leaves both services stopped. Without a marker
it prints "No restore is waiting for replay" and stops nothing. It refuses
while a `restore-instance` run is open on the host. It takes no backup-store
lock.

`backup restore-instance <name>` rebuilds the instance on a fresh host from an
instance backup in the local store, in the backup's release, which it switches
to through the launcher. Run it as the instance directory's owner. For a
locally built release, use a compatible source checkout instead and run
`pnpm openmapx backup restore-instance <name> --local-release`. For a custom release repository, verify it independently
and pass `--release-repository <registry/namespace/release-manifest>` on
start and resume. The pinned release must support the backed-up database
migration before the command writes recovery state. Steps 1 to 3 write files only (the progress file
`infra/docker/state/restore-instance.json`, the recovery kit and the extension
state); steps 4 to 9 run under one host lease on every service: the first
render, the database servers, the extension roles, the data (under the
backup-store lock), the second render and start, and the checks of
`openmapx check` with `openmapx data status`. The last step never refuses: it
records the ids of the failed checks in the progress file, or the reason when
the checks could not run. Flags: `--resume` continues the open run from the step
that did not finish, and takes over the host lease of an interrupted run whose
launcher container is gone; `--yes` answers yes when it asks whether the newest
backup in the store is the newest anywhere; `--local-release` restores a backup
made by a locally built release with this CLI. While the progress file has no
completion time, renders, starts and restarts refuse. See
[Rebuild on a new host](../administration/backup-and-restore.md#rebuild-on-a-new-host).

## `cache`

Inspect and clear the Redis cache. These commands run `redis-cli` inside the
`redis` container, so the stack must be running.

The current CLI does not pass the generated Redis password to `redis-cli`.
These commands therefore fail with `NOAUTH` against the managed authenticated
Valkey service. Do not disable authentication to make them work. The table below
describes their intended operations; it is not a working managed-deployment
cache maintenance procedure.

| Command                | Description                                                                                                                                                                                  |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cache list`           | List cache key namespaces and their counts.                                                                                                                                                  |
| `cache clear [target]` | Delete cached keys. `target` is an integration namespace (e.g. `geocoding`, expanded to `int:geocoding:*`) or a raw key glob (e.g. `cache:geocode*`). Flags: `--all` (FLUSHDB), `--dry-run`. |

A bare `cache clear geocoding` targets one integration's cache; pass `--all` (and
no target) to flush the entire database. `--dry-run` reports the match count
without deleting.

## `check`

```bash
openmapx check
```

Run health checks against the running services. It reads `docker compose ps`,
then fires in-network HTTP deep probes (from an ephemeral curl container on the
Compose network) that catch wedged-but-running states a plain healthcheck misses.
Pass `--no-probe` to skip the deep probes and report engine-level health only.
It also reports the free space and inodes of the instance's filesystems (data,
backups, state and Docker's, measured as the operations agent measures them)
and warns about running containers that log with `json-file` without
`max-size`; these lines print as warnings, never as errors.
The command exits non-zero if any service is unhealthy, restarting, or fails its
probe, and when `docker compose ps` prints something other than Compose's JSON.

`openmapx check --json` prints no table. Its only line on stdout is the
document `{"checks": [...]}`, each check with an `id` (such as `env.owner`,
`deployment.state`, `service-files`, `service.health:<service>`,
`service.probe:<service>`, `storage:<filesystem>` or `logging:<service>`), an
optional `service`, a `status` (`pass`, `warn` or `fail`) and a `message` of at
most 500 characters. Warnings and errors still print, on stderr. It exits 0 whatever the
checks found, so read the result from the document, and 2 when the stack's
containers cannot be listed. **Run checks** on **System → Health** runs it through the
operations agent, which redacts every message, and lists each check's id, status and message.

## `attention`

```bash
openmapx attention --session-file <path> [--json]
```

List the stored attention items that the admin panel's Overview shows, through
`GET /api/admin/attention` as the administrator session (the options of the
[Environment](#environment) section). It prints a table of each item's
severity, key, title, when it was raised and when it was acknowledged, most
severe first, or "Nothing needs attention." With `--json` it prints the API's
response body, `{"items": [...]}`, on one stdout line. An acknowledged item
that only needed acknowledging is no longer listed; one whose cause remains
stays until its source clears it. It exits 1 when the session file is refused
or the API cannot be reached or answers with an error.

## `launcher`

```bash
openmapx launcher print [--image <reference@sha256:…>]
openmapx launcher install <path> [--image <reference@sha256:…>]
```

`launcher print` writes the `openmapx` launcher of this release to stdout. The
image it runs before any configuration generation exists is `--image`, else the
image the launcher runs this CLI from; it refuses without either. `launcher install`
replaces the launcher at `<path>` in one rename. Under the launcher it refuses a
path outside the instance directory and the working directory, or one the
instance's owner cannot write, such as `/usr/local/bin`; install from the host
instead:

```bash
openmapx launcher print > openmapx.new && sudo install -m 0755 openmapx.new /usr/local/bin/openmapx
```

A named release attaches the same launcher as its `openmapx` asset, covered by
its `SHA256SUMS`, for the first installation. The launcher runs the CLI as the
owner of `infra/docker/state` (of the instance directory before `state`
exists) and refuses any other caller than that account or root. The CLI refuses
a launcher whose interface version it does not support and prints these
commands. `openmapx release cli-image <selector>` resolves a release like an
update check, pulls its ops-agent image by digest and prints the image; the
launcher's `--release` option uses it.

## `init`

```bash
openmapx init <dir> [--no-env]
```

Create an instance directory without a checkout. `<dir>` must exist and belong
to the account that runs the stack, not root; run the command as that account.
It creates `infra/docker/{state,data,secrets,backups,overrides,catalog-pins}`
(`state` and `secrets` mode 0700) and writes `infra/docker/.env` (mode 0600)
from the `.env.example` the release ships, with `OPENMAPX_HOST_DIR=<dir>` (its
real path), `UID`/`GID` of the directory's owner and `DOCKER_GID`, the group of
`/var/run/docker.sock`. It refuses an existing `.env`, a path `.env` cannot hold
(whitespace, control characters or any of ``# $ " ' ` \ : ,``) and, unless
`--no-env` is given, a Docker socket whose group it cannot read; it renders
nothing. Fill in `POSTGRES_PASSWORD` and `BETTER_AUTH_SECRET` and check
`DOCKER_GID` before the first render. `--no-env` creates only the directories,
for a host being rebuilt from a backup. The launcher runs `init` in the
directory it names.

## `transitous`

Manage the paired [Transitous](https://github.com/public-transport/transitous),
Transitland Atlas and MobilityData GBFS catalog pins used by the data-manager.
The managed pair is selected atomically under `infra/docker/catalog-pins/`.

| Command           | Description                                                                                                                                                      |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `transitous show` | Print the currently selected pair, including its generation ID.                                                                                                  |
| `transitous bump` | Ask the installed data-manager to resolve a paired proposal. Flags: `--yes` (skip confirmation), `--branch <name>` (default `main`). Active pins stay unchanged. |

Review the proposal in **Admin → Transit → Catalog pins**. Inspect the source,
country, URL and licensing changes; configure any newly required feed credentials;
then validate the inactive MOTIS slot. Activation requires passing, unexpired
validation, acknowledgement of the exact diff and final confirmation. It promotes
the tested dataset and selects its pair under the same retained operation.
Scheduled auto-bumps also create proposals and cannot approve them.

The MobilityData GBFS registry is part of the reviewed managed pair.
`transitous show` reads back that active pair and its generation ID; bump,
validation or a Data Manager restart alone does not activate a proposal.
The transport-apis catalog pin remains release-owned; maintainers update it in
the repository. See [Catalog pins](../guides/transit-engines.md#catalog-pins).

## Where to go next

- **[Getting started](../install/getting-started.md)** — the first-deployment
  walkthrough that strings these commands together.
- **[Managing services](../install/managing-services.md)** — selection, presets,
  rendering, and the service lifecycle in depth.
- **[Preparing data](../install/preparing-data.md)** — downloads, builds,
  regions, and hardlinks.
- **[Upgrading](../install/upgrading.md)** — pulling new images and re-rendering
  safely.
- **[Backup and restore](../administration/backup-and-restore.md)** — the backup
  workflow behind the `backup` commands.
