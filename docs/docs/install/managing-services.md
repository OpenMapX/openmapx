---
title: Managing services
description: Choose, enable, render, run, configure, and expose OpenMapX backend services with the openmapx CLI.
sidebar_position: 4
---

# Managing services

Use the `openmapx` CLI to select, configure, and run backend containers. Each
service has a manifest (`services/<id>/service.json` in the release); the
renderer combines the selected manifests into a Docker Compose stack. See
[How it works](../overview/how-it-works.md) for the service model.

Everything here runs through the host's `openmapx` launcher, in the instance
directory or below it:

```bash
openmapx <command> [args]
```

The launcher runs the CLI of the release the current configuration names, as
the owner of `infra/docker/state`; see
[Getting started](./getting-started.md#1-install-the-launcher). In a
development checkout, run the same commands as `pnpm openmapx <command>` from
the repository root.

The CLI auto-loads `infra/docker/.env` before it does anything, so the same
`DOMAIN`, secrets, and per-service overrides a Docker deployment reads are in
scope for every command.

## Seeing what's available

`services list` validates installed first-party and community manifests and
prints a table:

```bash
openmapx services list
```

```
ID            Version  Quality   Provides                            Enabled
data-manager  1.0.0    built-in                                      yes
nominatim     1.0.0    built-in  geocoder                            no
photon        1.0.0    built-in  geocoder                            no
postgis       1.0.0    built-in  database                            yes
redis         1.0.0    built-in  cache                               yes
...
```

A manifest that fails validation is left out of the table and a warning is
printed to stderr. Narrow the list with filters:

```bash
openmapx services list --capability geocoder       # only services that provide a capability
openmapx services list --quality built-in          # built-in | community
openmapx services list --enabled                   # only services in the current selection
```

To inspect one service's full manifest:

```bash
openmapx services get valhalla
```

List capabilities, shared data types, their providers, and consumers:

```bash
openmapx services capabilities
openmapx services capabilities --unrecognised      # flag non-standard capability names
```

## Enabling and disabling services

The set of services that participate in your deployment is the **selection**.
The default roots are `traefik`, `well-known`, `api`, `web`, `postgis`,
`redis`, and `data-manager`. Dependencies add `ops-agent` and `transitous-runner`.
Self-hosted routing, geocoding, transit, OSM query and tile services are
opt-in. [Public Overpass access](./configuration.md#osm-query-engines)
defaults to on. Custom selections replace the defaults. Include the core
services your installation needs.

```bash
openmapx services enable valhalla photon          # add services to the selection
openmapx services disable osrm                    # remove services from the selection
```

These commands persist the change to `infra/docker/state/ops-agent/service-selection.json`, a
deployment file. For example, a selection retaining the default app roots is:

```json
{
  "selected": [
    "traefik",
    "well-known",
    "api",
    "web",
    "postgis",
    "redis",
    "data-manager",
    "valhalla",
    "photon"
  ]
}
```

You only list the **root** services you want. The renderer expands the rest
automatically from declared dependencies, data producers, and proxy exposure. To see both the roots you asked for and the effective set
after expansion:

```bash
openmapx services selected
```

The output names the source (`env`, `file`, or `default`), requested roots,
and effective set after dependency expansion.

The selection is resolved from the first source that's present, in this order:

1. an explicit `--services` flag on `compose render` / `compose up`
2. the `OPENMAPX_ENABLED_SERVICES` environment variable
3. `infra/docker/state/ops-agent/service-selection.json`
4. the built-in core defaults

When `OPENMAPX_ENABLED_SERVICES` is set, `enable` and `disable` refuse to edit
the file. Edit the environment selection instead, or unset it to resume file-based
selection.

The admin panel works on the same selection: **Save Selection** writes
`infra/docker/state/ops-agent/service-selection.json` too, and its Services page shows the
selection exactly as `services selected` does.

:::note[Selection is not the same as running]
Editing the selection does not stop or remove containers. To retire an optional
service, stop it while it is still in the rendered stack, disable its root, then
render. Check `services selected` afterward: a remaining dependency can select it
again. To stop the entire generated stack, use `openmapx compose down`; avoid
`--volumes` unless you intend to destroy named-volume data.
:::

### Presets

A **preset** is a named bundle of root services, so you can say "start the
routing stack" instead of listing every id. Presets work on `services start`,
`stop`, `restart`, `update`, and on `compose render` / `compose up`:

| Preset         | Services                                                              |
| -------------- | --------------------------------------------------------------------- |
| `app`          | `api`, `web`, `well-known`                                            |
| `proxy`        | `traefik`                                                             |
| `dev`          | `postgis`, `redis`                                                    |
| `routing`      | `osrm`, `valhalla`                                                    |
| `transit`      | `motis`, `motis-feed-proxy`, `otp`                                    |
| `pelias`       | `pelias`, `pelias-pip`, `pelias-placeholder`, `elasticsearch`         |
| `nominatim`    | `nominatim`                                                           |
| `photon`       | `photon`                                                              |
| `tachyon`      | [`tachyon`](../guides/geocoders.md#tachyon)                           |
| `regol-server` | [`regol-server`](../guides/osm-data-queries.md#enabling-regol-server) |
| `overpass`     | `overpass`                                                            |
| `tiles`        | `tileserver`                                                          |
| `martin`       | `martin`                                                              |

Services outside a preset, including `data-manager`,
`ops-agent`, `local-ai`, `dawarich-app`, `dawarich-postgis`, `dawarich-redis`,
`dawarich-sidekiq`, `transitous-runner`, and `motis-staging`, are targeted
directly by service id.

Presets compose, and they mix freely with explicit ids:

```bash
openmapx services start --preset app,proxy,dev
openmapx services start postgis --preset routing
```

## Rendering the stack

OpenMapX has no hand-maintained compose file. The renderer reads the enabled
manifests and applies the stack:

```bash
openmapx compose render
```

Each render writes a **configuration generation** under
`infra/docker/state/ops-agent/configuration/generations/` and points
`infra/docker/state/ops-agent/configuration/current` at it. A generation holds:

- `docker-compose.generated.yml`: the compose file of the stack
- `docker-compose.generated.hardlinks.json`: the plan that maps each consumer
  to its data producer (applied later by `openmapx data link`)
- the selection it was rendered from, and the service settings and vault
  credentials saved in the admin panel

The admin panel's **Apply changes** writes the same kind of generation. A CLI render keeps what was
saved in the admin panel: it cannot read the database, so it takes those
settings and credentials from the current generation. Settings in `.env`
(`SERVICE_<ID>_<KEY>`) win over them in both.

The stack is addressed as Compose project `openmapx` with `infra/docker/.env` as
its environment. To run Compose by hand, name both:

```bash
docker compose --env-file infra/docker/.env \
  -f infra/docker/state/ops-agent/configuration/current/docker-compose.generated.yml ps
```

Rendering the same configuration produces the same stack content. Re-render any time the manifests, your
`.env`, the selection, or the registered community repos change. You can
override the selection or domain for a single render without touching the
persisted selection:

```bash
openmapx compose render --services api,web,well-known,data-manager,valhalla,photon
# --preset routing alone renders only that preset and its dependencies.
openmapx compose render --domain maps.example.com
```

`--domain` defaults to `DOMAIN` from `infra/docker/.env`. An explicit selection
alters the applied generation but not the desired selection file; the next normal
start/render returns to the persisted selection. Prefer `services enable` for
lasting changes. Presets on lifecycle commands target already-selected services;
they do not enable them.

**System → Deployment → Compose and host recovery** also offers revision-checked **Generate
configuration** without container lifecycle effects. Nonempty hardlink plans need
an already-running Data Manager. **Compose Up** preserves Data Manager and the
executing agent; use their guarded Apply/Update or **System → Deployment** or **System → Updates** workflows
to replace them. Full shutdown uses the host command below because it removes the
web control plane:

```bash
openmapx compose down
```

This retains volumes. Only add `--volumes` when intentionally destroying the
stack's volumes after reviewing backups. If the agent cannot start, repair the
host deployment before attempting further UI operations.

## Starting, stopping, and restarting

`services start` is the everyday command: it renders the full enabled stack,
applies the hardlink plan, and then `docker compose up -d` for the services you
name. Always pass the ids (or a preset) you want to bring up.

```bash
openmapx services start postgis redis data-manager
openmapx services start --preset app,proxy
```

To boot the whole enabled stack at once instead, use `compose up`, which renders
and then starts everything in the selection:

```bash
openmapx compose up
```

The remaining lifecycle commands are thin wrappers around `docker compose` and
expect a rendered compose file to already exist:

```bash
openmapx services stop motis otp                  # docker compose stop
openmapx services restart api                     # in-place reboot (does NOT re-render)
openmapx services update valhalla                 # pull images + replace container
openmapx services status                          # container table (all services)
openmapx services status valhalla                 # one service
openmapx compose pull [ids...]                    # pull images without starting containers
openmapx compose release --check                  # check candidate without changing release pins
openmapx control status                           # held services and unfinished operations
openmapx compose rotate-redis-password --confirm-clients-stopped # rotate Redis ACL/secret
```

The distinction between `restart` and `start`/`update` matters:

Stop, restart, start, update and `compose up`/`down` claim their services in the
operations agent's lease store first. While another operation holds one, the
command exits 1 and names the holding operation; `openmapx control status`
shows it, and [Upgrading](./upgrading.md#operations-whose-outcome-is-unknown)
describes how to resolve one whose outcome is unknown.

- **`restart`** reboots the container in place. It does not re-render, so it
  won't pick up a changed manifest, `.env`, or selection; use it to bounce a
  service whose image and config are unchanged.
- **`start`** re-renders first, so it picks up compose-file changes.
- **`update`** re-renders, pulls the selected images, starts their dependencies
  as they are, and then force-recreates only the target containers. The applied
  release pins stay. Select a newer
  application release through System → Updates or authenticated `update apply` after `compose release --check`; see [Upgrading](./upgrading.md).
  Use `--no-deps` to skip starting the dependencies when they are already healthy.
  For `api` without `--no-deps`, the database migration runs first in a one-off
  container, which can still start or replace the API's dependencies by Compose's
  own rules.
- **`compose rotate-redis-password`** rotates Redis credentials after clients
  (`api`, `data-manager`, and any extension clients) are stopped. Follow the
  [Redis rotation procedure](../guides/supporting-infrastructure.md#valkey--the-cache)
  for application and partial-failure recovery.

The PostGIS entrypoint forwards the first stop signal to PostgreSQL and waits
for it to exit, preserving its exit status. Docker allows the declared five-minute
shutdown grace before forcing termination. A stop during startup cancels readiness
or password synchronization without marking the database healthy. This container
grace is separate from the deadline of the service-management request.

For a single one-off check of the running containers across the stack:

```bash
openmapx check
```

You can also audit declared capabilities across installed service manifests:

```bash
openmapx services capabilities
openmapx services capabilities --unrecognised
```

For MOTIS upgrades, update ops-agent and data-manager together before resuming
promotion. Both must support confirmed primary and staging stops. If a stop or
recovery has an unknown outcome, inspect the containers and keep promotion
paused. See [MOTIS operations profiles](../administration/motis-operations-profiles.md)
for dataset recovery; a restart acknowledgement alone is not a health check.

### Lifecycle operation deadlines

Admin/API lifecycle operations run through the ops-agent with a finite budget for the
whole Docker Compose command: ten minutes for stack start and service start,
stop, restart, recreate, isolated recreate, and removal. This accommodates the
built-in PostGIS five-minute shutdown grace with room for startup work. The
broker allows another thirty seconds for settlement, and the API's result wait
adds five seconds to that broker deadline; async HTTP submission timeouts remain
unchanged. Host CLI lifecycle commands invoke Docker Compose directly and do
not inherit this broker deadline.

The ten-minute limit includes all stop/start work in a command, including
sequential dependency work. It does not grow with the number of services.
Longer custom shutdown graces, or a dependency chain whose aggregate work
exceeds ten minutes, are outside this guarantee and remain subject to the
bounded deadlines. The manifest duration syntax is unchanged.

Cancellation and deadline expiry terminate the Docker CLI process group, but
Docker may continue work in the daemon after the CLI exits. A timeout therefore
does not establish the final container state. Inspect the affected services
before deciding what to do next; do not automatically retry or repair the
operation.

## Viewing logs

```bash
openmapx services logs valhalla                   # last 100 lines
openmapx services logs valhalla --tail 500
openmapx services logs valhalla --follow          # stream
```

## Building prepared artifacts

A few engines can't boot from raw OSM data; they need a prepared graph or tile
set built first. Those services declare a build hook in their manifest; today
that's `osrm`, `otp`, `pelias`, and `tileserver`. The build runs inside
a Dockerized helper, so you don't install `osmium` or friends on the host.

```bash
openmapx services build osrm tileserver --region europe/germany
```

`--region` picks the OSM extract to build against. After a successful build, the
CLI re-renders and re-applies hardlinks so the new artifacts are wired into the
stack. Use `--continue-on-error` (on `build`) or `--fail-fast` (on `build-all`)
to control behavior when one service's build fails.

`services build-all` builds every installed service declaring a build command,
including engines outside your selection. It currently plans OSRM, OTP,
Pelias, and TileServer GL in that order. Prefer explicit IDs for a small deployment.
Builds refuse running consumers; [Preparing data](./preparing-data.md#building-prepared-artifacts)
lists the consumers to stop. MOTIS has no build: the transactional transit sync
builds, probes and promotes its data.

The source data those builds consume (OSM
extracts, GTFS feeds, map glyphs) is downloaded and refreshed separately. See
[Preparing data](./preparing-data.md) for the full data workflow, including the
one-command `data update` refresh that downloads, builds, renders, and links in
sequence.

## Configuring a service

Many services expose operator-tunable settings through a `configSchema` in their
manifest (Valhalla's elevation and admin-boundary toggles, for example). Values
resolve at render time through a three-layer cascade, highest priority first:

| Priority | Source               | Where it lives                              |
| :------: | -------------------- | ------------------------------------------- |
|    3     | Environment variable | `SERVICE_<ID>_<KEY>` in `infra/docker/.env` |
|    2     | Database             | the admin panel's per-service config form   |
|    1     | Schema default       | the manifest's `configSchema` default       |

Environment variables always win, which keeps Docker deployments predictable.
The env-var name is `SERVICE_` + the uppercased service id (hyphens become
underscores) + `_` + the uppercased config key:

```bash
# infra/docker/.env
SERVICE_VALHALLA_BUILD_ELEVATION=false
PHOTON_REGION=germany
```

Because the cascade runs at render time rather than container startup, a change
to `.env` or the admin config form takes effect only after you re-render and
apply the change to the affected service:

```bash
openmapx compose render
openmapx services update valhalla
```

The admin panel's **Save & Apply** reads the database configuration and vault,
writes a generation, and recreates the affected service. A host CLI render has
no direct database/vault access: it preserves values from the **last applied
generation** and overlays environment settings. Values saved in the database but
not yet applied are therefore unavailable to a fresh CLI render.

Apply newly saved admin settings before using the CLI to recreate their services.
After that apply, CLI renders preserve them. The API receives schema-backed
`SERVICE_*` overrides as environment references; after editing `.env`, use a host
CLI render/start to apply them and recreate `api` when its environment needs
updating. A container restart does not reload changed environment variables.

For example:

```bash
openmapx services start valhalla
# When API or data-manager environment changed:
openmapx services start api data-manager
```

:::note[Data-manager credentials are separate]
The transit pipelines run inside the `data-manager` container, which can't
see the integration host's config cascade. Authenticated catalog feeds use the Transitous API-key file mounted at
`/config/transitous/api-keys.json`. Other daemon settings must be explicitly
forwarded by `services/data-manager/service.json`; placing an arbitrary variable
in `.env` does not pass it to that container.
:::

## Changing a service's files {/* #service-file-overrides */}

Services mount configuration files and scripts that the release ships: Martin's
`martin.yaml`, OTP's `build-config.json`, Traefik's `traefik.yml` and
middlewares, PostGIS's entrypoint, and others. They come from the release the
stack runs. Render copies them into
`infra/docker/state/ops-agent/service-files/<service>/<hash>/` with each
configuration generation, and the containers mount those copies read-only. The
current generation's `service-files.json` names the `<hash>` each service
mounts. In a development checkout, editing a file under `services/` changes
nothing either.

To change one, put the whole file in an override, at the same path below
`infra/docker/overrides/services/<service>/`. Start from the copy the service
mounts now, in the instance directory, as the account that runs the stack:

```bash
tree=$(sed -n 's/.*"martin":"\([0-9a-f]*\)".*/\1/p' \
  infra/docker/state/ops-agent/configuration/current/service-files.json)
(umask 022
  mkdir -p infra/docker/overrides/services/martin/config
  cp "infra/docker/state/ops-agent/service-files/martin/$tree/config/martin.yaml" \
    infra/docker/overrides/services/martin/config/
  chmod 644 infra/docker/overrides/services/martin/config/martin.yaml)
"$EDITOR" infra/docker/overrides/services/martin/config/martin.yaml
openmapx compose render
openmapx services update martin
```

The copy is read-only (mode `0444`), hence the `chmod`. You can also write the
override from scratch, or take the file from the release's source at its tag.

The `umask 022` matters on Debian and Ubuntu, whose default umask of `002`
makes new files and directories group-writable, and render refuses those. To
fix existing ones: `chmod -R g-w,o-w infra/docker/overrides`.

An override replaces the whole file, so it does not pick up later changes
to the release's copy. For example, an override of
`services/tileserver/config/config.json` must list the `street_detail` archive
beside `openmapx` for the 3D view's street detail.

Render uses the override in place of the release's file. Because the copy's
directory is named after what it holds, `services update` (or **Apply changes**
on the service page in the admin panel) gives the service its new file. Delete the override to go
back to the release's file.

- An override is a whole file, owned by the deployment's user, with one link,
  that neither its group nor others may write. Its directories must be the
  same, and none of them may be a symbolic link. A directory at a file's path
  (as `mkdir -p` of the file's own path leaves) is not an override of it.
- If an override replaces a file the release ships but breaks these rules, render
  fails and names the file. Using the release's file instead could silently
  drop what the override changes, a basic-auth gate for example. A
  configuration saved in the admin panel then fails with the same reason, and
  is not applied.
- An override of a path the release doesn't ship is reported and ignored.
  The one exception is Traefik's dynamic directory. A YAML or TOML file there,
  such as `traefik/config/dynamic/auth.yml`, is added to Traefik's
  configuration. `generated-routes.yml` is render's own.
- Render's output, the operations agent's log and `openmapx check` list the
  overrides in use, by name only. That list is information. In
  `openmapx check --json` and in **Run checks** on **System → Health** it is
  the message of the `service-files` check, which passes while the list is
  only information. A changed release file under an override, or an ignored
  override, makes that check a warning (⚠).

**When a release changes a file you override.** The agent's state records, for
each override, the release file it replaced. When a later release changes that
file, render, `check` and Health's checks say so, and the override keeps
replacing it. Compare your override with the new release file, carry over what
you need, and save the override again. **Editing the override is how you
acknowledge the release's change**: render then records the current release
file as reviewed. If the override needs no change, any change to its bytes
acknowledges it, a comment or a blank line at the end for example.

**Files a container rewrites.** Valhalla's `configure_valhalla.sh` rewrites
`valhalla.json` on every start. Such a file (`writableCopy` in its manifest)
gets a writable copy, here `infra/docker/data/valhalla/config/valhalla.json`.
Render seeds the copy from the release's file or your override, and seeds it
again only when that seed changes. In between, Valhalla's own rewrite stays.
A missing copy is seeded before the configuration is applied; if that fails,
render fails with the reason, since Docker would otherwise create a directory
in its place and Valhalla could not start.
Override `services/valhalla/config/valhalla.json` to change what it starts
from; editing the copy lasts only until the next seed.

Under `OPENMAPX_RELEASE=local`, for development, no release supplies the
files. A render on the host reads the checkout's own `services/` files. The
operations agent has no checkout: its renders, such as an admin-panel
configuration change, use the files embedded in its image, which a local build
took from the checkout as it was then. After you edit a file under
`services/`, a host render uses the edit at once; the agent uses it only once
you rebuild the ops-agent image from the checkout and recreate the agent from
that image. Each such agent render says so in its output. Overrides apply to
both.

The agent's files are the checkout's only when its image is a local build.
`OPENMAPX_RELEASE=local` does not clear the release pins of the applied
configuration, which keep pinning the release's images until you clear them with
`pnpm openmapx compose release --clear` from the checkout. The installed launcher refuses to clear pins. An ops-agent image pulled by its
tag, such as `ghcr.io/openmapx/ops-agent:main`, is a published build, not
yours. In either case the agent renders that release's service files, not your
checkout's.

## Exposure: what's reachable from outside

By default every service is reachable **only** on the private `openmapx` Docker
network; other containers reach it by its project-unique name
(`http://openmapx-valhalla:8002`, `http://openmapx-nominatim:8080`). Nothing is
exposed to the host or the internet unless
its manifest opts in, in one of two ways:

- **Proxy routing** (`exposure.proxy`) generates file-provider routes for
  bundled Traefik, or Docker labels for an operator-run Traefik. Requests under your
  domain route to the container. TileServer GL, for example, is served at
  `https://${DOMAIN}/tiles/`.
- **Host port binding** (`exposure.hostPorts`) publishes a container port on
  the host. These default to binding `127.0.0.1` (loopback only), so a port is
  reachable from the host itself but not the public internet unless the manifest
  deliberately binds a non-loopback address.

Inspect exposure before starting a service. A community service requesting a
non-loopback host port is flagged as publicly accessible in the install preview.
Approved platform proxy routes and community host ports have different trust
boundaries; see the [service-manifest contract](../developer/service-manifest.md).

Extensions request grants for host directories, networks, database roles and
other access beyond the default container. The install review shows every grant;
updates adding one stop for approval. Optional services are registered but stay
stopped until enabled in Services. Container health determines install completion;
without a health check the service must run unchanged for 30 seconds.

A loopback port that is already taken on the host can be moved from
`infra/docker/.env` with `<SERVICE>_HOST_PORT`, for example
`DATA_MANAGER_HOST_PORT=14000` or `POSTGIS_HOST_PORT=15432`. The CLI follows
`DATA_MANAGER_HOST_PORT` when it talks to the data-manager.

### Behind an existing reverse proxy

On a host where another Traefik already owns ports 80 and 443, OpenMapX can
route through it instead of starting its own. That Traefik must use the Docker
provider. Set its network, entrypoint and certificate resolver in
`infra/docker/.env`:

```bash
OPENMAPX_PROXY_NETWORK=proxy
OPENMAPX_PROXY_ENTRYPOINT=https
OPENMAPX_PROXY_CERT_RESOLVER=myresolver
```

The bundled `traefik` service is then never selected. Every routed service
(`web`, `api`, `well-known`, `tileserver`, …) joins the external
network, and its labels carry the entrypoint, resolver and network. The label
router, service and middleware names start with `openmapx-` (`openmapx-api`,
`openmapx-web`, …), so they do not clash with other projects on the same
Traefik.

Internal traffic uses project-unique names, so the shared proxy network cannot
capture it. Every service answers to `openmapx-<service-id>` (`openmapx-api`,
`openmapx-postgis`, `openmapx-redis`, `openmapx-data-manager`, …) on the
stack's own networks only, and every internal URL OpenMapX renders uses those
names. Docker also knows each service by its bare ID, such as `redis`, but on
the shared network that name could resolve to another project's container, and
OpenMapX never uses it. If you set an internal URL in `infra/docker/.env` or in
a community service's settings, use the `openmapx-<service-id>` name as well.
Re-render and start the stack as usual.

Copy `services/traefik/config/dynamic/middlewares.yml` into the external
Traefik's file-provider directory. The routes reference its middlewares with
`@file`, and Traefik disables a router whose middleware is missing. Without
`internal-deny@file`, requests to `/api/internal` fall through to the general
`/api` route and reach endpoints that are meant to be unreachable from outside.
The bundled Traefik also adds HSTS on its entrypoint. Behind your own proxy,
configure HSTS there, for example with the `hsts@file` middleware from the same
file.

Place, transit and road-condition ids travel encoded in the request path, for
example `/api/places/osm%3Anode%2F1`. Traefik 3.6.4 to 3.6.6 rejects encoded
slashes and similar characters with a 400 by default, so give the external
entrypoint the same `encodedCharacters` settings as the bundled
`services/traefik/config/traefik.yml`. Without them, opening a place or a
transit stop fails on those versions.

## Where to go next

- [Getting started](./getting-started.md): the first-deployment walkthrough
  that ties these commands together.
- [Preparing data](./preparing-data.md): downloading OSM, GTFS, and map glyphs,
  and the build/link pipeline.
- [Configuration](./configuration.md): `.env`, secrets, and the admin
  panel.
- [Upgrading](./upgrading.md): pulling new images and re-rendering safely.

## PostgreSQL workload diagnostics

API and data-manager connections carry the bounded static application names
`openmapx-api` and `openmapx-data-manager`. Inspect them in `pg_stat_activity`
without exposing connection URLs. Integration queries on the public request path
(POI search, notable places, aliases, Overture) use a separate API pool named
`openmapx-api-integrations`, with at most 4 connections and a 5-second statement
timeout. Transactions of integrations that own data use a third pool,
`openmapx-api-extensions`, with at most 2 connections; each transaction sets
its own statement and idle-in-transaction timeouts. The main API pool keeps at
most 10 connections and no statement timeout. The API, which runs as one process
per instance, therefore opens up to 16 connections, and one more while it applies or
checks an extension's migrations. Application names label clients;
`pg_stat_statements` aggregates statements by database, user and query identity,
not by application name. Attribute jobs with isolated replay windows or spans.

`POSTGIS_DIAGNOSTICS=false` and `POSTGIS_TRACK_IO_TIMING=false` are independent
container defaults. With both disabled the wrapper adds no diagnostic arguments.
On an initialized database, diagnostics opt-in resolves the effective
`shared_preload_libraries` with PostgreSQL's own configuration reader, preserves
its entries and adds `pg_stat_statements` once. Unresolvable or unusual quoted
preload syntax fails closed with a bounded message. Initialize the database with
diagnostics disabled first. Planning tracking stays off; I/O timing requires its
own opt-in and a separate overhead measurement.

These diagnostics are opt-in; the default deployment leaves them disabled. Before enabling either flag, verify a
backup and restore, accept the wrapper's graceful shutdown and the ops-agent stop
deadlines together, rehearse on disposable staging, and arrange a restart window.
Set the chosen flags as `POSTGIS_DIAGNOSTICS` / `POSTGIS_TRACK_IO_TIMING` in `.env`, render
and recreate the service in that window. A restart alone does not apply changed
container environment. A database operator then installs the extension with
`CREATE EXTENSION IF NOT EXISTS pg_stat_statements`. Verify the settings,
extension availability, health and an actual query before returning traffic.

Collect existing counters without resetting production statistics. Use
`pg_stat_statements(false)` and select only counters and identifiers; do not expose
query text or grant public statistics access. Measure I/O timing overhead against
the same disposable workload before enabling it. Rollback restores the previous
flag values through the same authority and uses another scheduled safe restart;
it preserves prior preload entries and saved evidence. No automatic activation,
production statistics reset or shutdown acceptance is implied by these options.

The [disposable replay protocol](../developer/self-hosting-replay.md) describes
source-level comparisons and their acceptance limits.

## Optional BRouter bicycle routing

BRouter is an opt-in service for cycling. Its segment downloads use an independent
region setting and need room for active and replacement generations. Follow
[Optional BRouter bicycle routing](../guides/routing-engines.md#optional-brouter-bicycle-routing)
for setup, tuning, update behavior, fallback limits, and attribution.

## Move prepared data between instances

The admin panel's **Data → Prepared transfers** section uploads, validates,
previews and imports prepared tileserver, OSRM, OTP, Pelias and MOTIS bundles. It
also exports verified prepared data into an authenticated, temporary download.
The CLI's `data export` and `data import` commands use the same archive
validator and journaled publisher.

Use a bundle from a complete build with matching destination runtime images.
Validation checks the archive's framing, declared membership, sizes and SHA-256
hashes before publication. Archive paths, links, devices and undeclared files
cannot select host destinations. A successful upload or validation is not an
import: review the compatibility preview and explicitly confirm publication.
Imports currently support at most 10,000 payload files and directories.

Stop all consumers listed in the preview using the normal service controls.
Import never stops or starts containers, pulls images, or applies pending desired
configuration. It applies the already-current generation's hardlink plan through
the original import job; a nonempty plan requires Data Manager already running.
If files commit but the hardlink follow-up fails, keep consumers stopped and
reconcile that generation before starting them. Partial or unknown outcomes stay
visible in Activity and retain their original ownership; retrying observation does
not repeat publication.

MOTIS cannot be exported in this release: a candidate that transit sync
promoted cannot be exported yet, and exporting one is planned. Export requires a
retained portable recipe, a compiled candidate and a build record, and transit
sync does not write that record; only MOTIS data that was itself imported from a
bundle has one, and this release cannot produce such a bundle. Source
credentials and generated proxy configuration are excluded from the bundle. The
destination must have the same approved catalog pins and all required managed feed
credentials; the preview lists credential identifiers without their values. Host
credential-file overrides require explicit host preparation. Import rebuilds the
private candidate and proxy files offline from those pins and destination secrets.
Existing `live` and `staging` slot links are preserved; replaced data does not
inherit an old successful health check. Start and validate it through the normal
MOTIS workflow before treating it as ready.

Uploads stream directly, and downloads use browser-native navigation where the
client's origin and authentication permit it. Other clients require a streaming
file sink. Unsupported browsers receive guidance instead of buffering a large
archive in browser memory. Leaving the page aborts only an active byte transfer;
queued validation, import and export jobs continue in Activity. Cancel durable
work there. Deleting a stage owned by unfinished work returns a conflict.

Default agent limits are a 1 TiB upload, 2 TiB expanded archive, 4 TiB combined
stage quota, a five-minute idle timeout and a 72-hour transfer deadline. Upload
stages expire after 96 hours; prepared downloads expire after 24 hours. The
private deployment policy at `/run/openmapx/artifact-transfer-policy.json` can
adjust bounded limits and memory allocation. The UI reports the effective limits,
reservations and currently observable free space; unavailable capacity refuses
admission. Country-scale throughput depends on disk, memory, ingress and timeout
configuration and is not established by a small successful transfer.

The agent reconciles stages at startup and every 15 minutes, processing at most
1,000 per sweep. Linux descriptor locks preserve live byte owners and permit
partial-upload cleanup after actual process death. Non-Linux development hosts
retain uncertain orphan bytes for operator recovery. Expiry never releases an
unknown publication or cancels its job. Completed stage tombstones retain request
replay protection for seven days after expiry, with at most 10,000 retained
records. Failed cleanup keeps its quota charged and is retried; unknown purpose
claims remain pinned until their original evidence resolves.
