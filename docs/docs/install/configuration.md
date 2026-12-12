---
title: Configuration
description: Reference for the environment variables an OpenMapX deployment reads from infra/docker/.env, with required values, defaults, and how to generate each secret.
sidebar_position: 3
---

# Configuration

Configure the managed deployment in `infra/docker/.env` and the admin panel.
Start from the tracked example:

```bash
cp infra/docker/.env.example infra/docker/.env
chmod 600 infra/docker/.env
```

The CLI loads this file without overriding existing shell variables and passes it
explicitly to Compose. Compose, whether the CLI, the operations agent or its
configuration helper runs it, interpolates only this file: a variable exported in
a shell or set on the agent's container does not reach the stack, so put every
stack setting here. The CLI warns when a shell variable differs from this file.
Of the Docker client settings, only `DOCKER_HOST` and `DOCKER_CONFIG` reach
Compose. It must be a regular file owned by the deployment's user,
with one link and no group or other write, like the files under
`infra/docker/secrets/`. Rendering, stack commands and the operations agent
refuse any other `.env` and leave it as it is; `openmapx check` names the
problem and the fix. Generated configuration lives below
`infra/docker/state/ops-agent/configuration/current/`, so a bare `docker compose up` in the
instance directory does not address the stack. Use the CLI commands in
[Managing services](./managing-services.md).

Compose substitutes `${VAR}` references when containers are created. Per-service
settings are resolved during rendering; admin values must have been applied to a
configuration generation before a CLI render can preserve them. Integration
settings and credentials usually belong in `/admin/integrations`. Environment
overrides take precedence within those configuration layers. Selected local
service endpoints can take precedence over an integration's endpoint setting;
see [Backend endpoint overrides](#backend-endpoint-overrides).

:::caution[Apply configuration after editing]
Changing `.env` does not update running containers. Run
`openmapx services start <affected-service>` to render and apply the new
configuration. Recreate `api` as well when its environment or applied service
selection changes. `services restart` only restarts the existing container.
:::

## Core / required

Configure these before the first render or start. Replace example values and
generate independent secrets for this deployment.

| Variable            | Description                                                                                                                                                                                                                                                                                                                                                                    | Required / Default          |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------- |
| `DOMAIN`            | Public domain. Drives Traefik routing, the auth URLs (`BETTER_AUTH_URL`, `PASSKEY_RP_ID`, `PASSKEY_ORIGIN`), the web app's `NEXT_PUBLIC_API_URL`, tile-server URLs, and the outbound contact identity (the contact address in third-party User-Agent strings and the email `From` fallback). Point DNS at the host; add an AAAA record only with working IPv6.                 | Default `localhost`         |
| `ACME_EMAIL`        | Contact email for Traefik's automatic Let's Encrypt TLS certificates.                                                                                                                                                                                                                                                                                                          | Default `admin@example.com` |
| `POSTGRES_PASSWORD` | Unique password of the PostgreSQL superuser, which only PostGIS administration and the CLI's backups and restores use; `api` and `data-manager` have their own roles (see [Database roles](#database-roles)). Generate it before the first render with `openssl rand -hex 32`; it must be at least 24 characters and must not be a known placeholder or match `POSTGRES_USER`. | **Required**                |
| `OPENMAPX_HOST_DIR` | Absolute host path of the instance directory. The `ops-agent` container shells out to `docker compose` and mounts `infra/docker` (read-only) and its runtime directories from this path at the same paths inside the container, so generated bind sources resolve correctly. `openmapx init` sets it to the directory's real path.                                             | **Required** (no default)   |
| `DOCKER_GID`        | The host's docker-socket group id. The `ops-agent` container mounts the Docker socket (`/var/run/docker.sock`) as a non-root user and must join this group, or host container lifecycle operations fail with "permission denied". Find it with `stat -c %g /var/run/docker.sock`. Compose has no fallback, so it must be set; `.env.example` pre-fills `999`.                  | **Required**                |

:::note[Domain and TLS networking]
Traefik serves HTTP/3 (QUIC) on UDP/443 and the OpenMapX Docker network is
dual-stack. For IPv6 to reach published ports, the Docker daemon needs
`ip6tables` enabled and working host IPv6 forwarding/firewall rules. Review the
Docker daemon configuration before changing it; restarting Docker affects all
containers on that host.
:::

:::caution[Compose's required-variable check is not a strength check]
The `${VAR:?required}` syntax rejects an unset or empty value only. It does not
recognize a public example value, a username reused as a password, or a weak
short value. `openmapx compose render`, service start, and `openmapx check`
validate deployment secrets before rendering or checking the stack. Production
database bootstraps repeat the database check, while the API and data-manager
repeat the checks for their respective application secrets, so direct Compose
use cannot bypass the policy. Errors report only the policy reason, never the
credential or full database URL.
:::

### Database roles

`api` and `data-manager` never use the superuser. Each connects as its own
role, `openmapx_api` and `openmapx_data_manager`. `openmapx compose render`
generates their passwords once, in `infra/docker/secrets/postgres-api-password`
and `infra/docker/secrets/postgres-data-manager-password`, and refuses to render
when the two are equal. PostGIS creates or updates both roles on every start,
before it reports healthy.

- `openmapx_api` owns the `public` schema and runs the migrations, so it owns
  every table they create, including data-manager's `data_manager` tables. The
  database itself stays the superuser's, so the API cannot change database-wide
  settings.
- `openmapx_data_manager` may read and change only the `data_manager` tables and
  create schemas for the indexes it rebuilds (search, Overture, notable and
  ambient places). The API can read those schemas. It may also read the API's
  migration history (`drizzle.__drizzle_migrations`): at startup it waits, for
  up to five minutes, until the API has applied the migrations its release
  expects, and exits with the expected and found versions otherwise.
  Data-manager has no access to accounts, administrative jobs or saved
  configuration.

PostGIS, `pg_trgm`, `fuzzystrmatch` and `btree_gist` live in the `extensions`
schema. It belongs to the superuser, and only the superuser can create objects
in it; every role may use it. PostGIS installs the extensions there on every
start, before it reports healthy. The image's own initialisation script, which
would install PostGIS into `public` together with the topology and TIGER
geocoder extensions and a `template_postgis` database, is replaced by a no-op.
PostGIS cannot be moved to another schema once installed.

Each role's search path is set by PostGIS on every start, and settings a role
gives itself are reset:

| Role                    | Search path          | Notes                                                                                           |
| ----------------------- | -------------------- | ----------------------------------------------------------------------------------------------- |
| `openmapx_api`          | `public, extensions` | Reads its own tables from `public` without a schema                                             |
| `openmapx_data_manager` | `extensions`         | Names the schema of every table; a session idle inside a transaction is closed after 10 minutes |
| `openmapx_tiles`        | `extensions`         | Martin's login; it asks for the PostGIS version when it connects                                |

The tile functions search `pg_catalog, extensions, pg_temp`, and so does the
flow tile provider they call, unless it sets its own. An extension's roles
search the path its installation approves; see
[Community extensions](../administration/community-extensions.md). No service's
role but the API's searches `public`, so no function the API creates there can
stand in for one another service calls without a schema.

PostGIS revokes the right to connect to the `postgres` and `template1`
databases from every role but the superuser on every start, so the roles
above, and the roles an extension's installation approves, work in the
`openmapx` database only. Each extension role may hold at most 20 connections,
and every provision resets the settings it gave itself.

Data-manager is the least trusted of the two: its code must never run with the
API's or the superuser's rights. Two structural rules keep it that way:

- An event trigger installed by PostGIS lets data-manager create, change and
  drop only tables, indexes, sequences and schemas named after its indexes. It
  refuses everything else, including views, extensions, functions, procedures,
  operators, casts, domains, types, rules, triggers, row-level policies, grants
  and comments, so nothing the API reads runs data-manager code.
- A check constraint, default, generated column or index expression runs in the
  session that writes the row or builds the index. Only data-manager writes its
  tables, and a backup restore recreates each role's objects, and loads its
  tables, in a session of that role (see
  [Backup & restore](../administration/backup-and-restore.md#restoring)).

The API may create only the schemas `data_manager` and `drizzle`, and schemas
named `ext_<id>`, reserved for installed integrations, so it cannot
take a name that data-manager, the tile server or the superuser trusts. It may
install no extension, whose script would run as the superuser and find names
through the `public` schema the API owns. PostGIS's own superuser SQL and the CLI's restore steps
search only the system catalogs, so no object the API creates in `public` can
stand in for a built-in they call. The CLI changes API tables (`openmapx users`,
the erasure replay and the closing of restored jobs after a restore) as
`openmapx_api`. Make your own changes to API tables the same way:
`docker exec -it openmapx-postgis psql -U openmapx_api -d openmapx`.

The tile server's roles may create nothing at all. PostGIS creates the tile
function itself and hands it to `openmapx_tiles_owner`, and a restore refuses
a backup holding any other object of a role that cannot log in, so code that
runs as the tile owner can leave nothing behind for a restoring superuser.
The traffic-flow tile function calls the `segment_flow` function on which the
tile owner holds an explicit `EXECUTE` grant, in a schema it may use outside
the `tiles` and `public` schemas, owned by neither a superuser nor an
`openmapx_` role. The tile owner reads in that provider's schema only the
tables and functions the provider grants it; PostGIS grants it nothing there
(see [Martin overlays](../guides/map-tiles.md#martin-overlays)). PostGIS also
revokes from every role but the superuser the right to create large objects,
which no event trigger sees and nothing in OpenMapX or installed extensions uses.

These guarantees have known limits:

- A compromised API can run code as data-manager through a trigger, rule,
  policy or default on the `data_manager` tables it owns. That gives the API
  data-manager's right to change its schemas, never the superuser's rights, as
  long as no service connects as the superuser.
- A superuser session of your own runs a role's code with superuser rights
  when it reads or writes an object that role owns, such as a view, or a table
  with a trigger, default or check constraint, and when it calls a function or
  operator in `public` by its `public.` name or through the default search
  path, which includes `public`. Connect as the owning role, or run
  `SET search_path = pg_catalog, extensions` first; that also finds PostGIS,
  which the default search path does not.
- PostGIS grants every role read access to its catalogue tables
  (`spatial_ref_sys`, `geometry_columns` and `geography_columns`).

There are no environment variables for these passwords. To change one, delete
its file, render again and restart PostGIS, `api` and `data-manager`.

## Secrets

Authentication and internal service secrets. `BETTER_AUTH_SECRET` must contain
at least 32 characters in production; the CLI validates it before deployment and
the API validates it again at startup. Generate each with the command shown.

| Variable               | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Required / Default |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| `BETTER_AUTH_SECRET`   | Better Auth session-signing key. The API refuses to start without it and rejects production values shorter than 32 characters. Generate with `npx @better-auth/cli@latest secret`.                                                                                                                                                                                                                                                                                                                                                    | **Required**       |
| `OPENMAPX_SECRETS_KEY` | Not set in `.env`. The key that encrypts the secrets the API stores in the database (the credential vault, personal timeline credentials and secret settings such as the SMTP password) is the file `infra/docker/secrets/secrets-key`, which `openmapx compose render` generates only once and mounts into `api` as `OPENMAPX_SECRETS_KEY_FILE`. The API refuses this variable beside the file. The former 64-character hex format is not accepted. See [Generated secret files and recovery](#generated-secret-files-and-recovery). | Do not set         |

### Data-manager caller tokens

Three callers use the data-manager's protected routes, and each has its own
bearer token: `api`, the operations agent (including the CLI commands it
runs), and the CLI on the host. `openmapx compose render` generates the three
once, in `infra/docker/secrets/data-manager-api-token`,
`data-manager-ops-agent-token` and `data-manager-host-cli-token`, and refuses to
render when two are equal. The data-manager reads all three. It admits the
API's token only to the routes the API uses and refuses it with `403`
elsewhere, for example on the configuration fence. The agent's and the host
CLI's tokens reach every route, since both can read every token file anyway;
they stay separate so that each can be rotated alone and the agent's token
never has to appear in host scripts.

Each service receives only a token **file path**; there are no environment
variables for these tokens. The host CLI reads its file from
`infra/docker/secrets/` itself.

## Docker & host wiring

How the containers find the host, the instance directory, and bind-mounted volumes. The
required pieces of this group are listed under [Core / required](#core--required)
(`OPENMAPX_HOST_DIR`, `DOCKER_GID`); the rest are optional.

| Variable                               | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Required / Default                                                                             |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `OPENMAPX_CUSTOM_INTEGRATIONS_DIR`     | Container path where community integrations (installed by the admin panel or CLI) are mounted. Leave at the default unless you also change the `api` bind-mount target.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Default `/app/custom_integrations`                                                             |
| `OPENMAPX_SAFE_MODE`                   | `1` starts the API in [safe mode](../administration/safe-mode.md): no installed extension is loaded, built-in integrations are. While it is set, safe mode cannot be left from the administration; remove it, then run `openmapx compose up`, which recreates the `api` container with the changed environment (a restart keeps the old one).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Unset                                                                                          |
| `OPENMAPX_API_RUNTIME_DIR`             | Directory where the API keeps the files that survive its restart, such as `safe-mode.json`. Compose sets it to the bind mount of `infra/docker/data/api-runtime`; set it only for an API run from a development checkout. Without it, such an API uses `infra/docker/state/api-runtime` there, created for your user only, and ignores it when it is a symbolic link or another user's.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Compose sets `/var/lib/openmapx/runtime`; otherwise `infra/docker/state/api-runtime`           |
| `OPENMAPX_EVENT_LOOP_WATCHDOG_MS`      | Milliseconds the API's event loop may stay blocked before the API ends itself, so an extension that freezes it restarts the container and counts towards [automatic safe mode](../administration/safe-mode.md#automatic-safe-mode). Values below `5000` are raised to `5000`; `0` turns the [event-loop watchdog](../administration/safe-mode.md#event-loop-watchdog) off. While installed extensions load at start-up it waits `60000`, or this value when larger.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Default `30000`                                                                                |
| `UID`                                  | The deployment's user: the stack's own containers (`api`, `ops-agent`, `data-manager`, MOTIS, Transitous) run as `UID:GID` and own their files. `openmapx init` writes it from the instance directory's owner (in a development checkout, the first render writes it from the checkout's owner) and refuses a directory root owns; the operations agent only reads it. Renders and stack commands must run as this uid.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Written by `openmapx init`; keep an explicit value                                             |
| `GID`                                  | The deployment's group, written from the instance directory's group like `UID`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Written by `openmapx init`; keep an explicit value                                             |
| `DATA_MANAGER_URL`                     | Base URL `api` uses to reach the data-manager. Compose overrides this to the data-manager's project-unique name on the stack network automatically.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Default `http://localhost:4000` (`pnpm dev`); compose sets `http://openmapx-data-manager:4000` |
| `DATA_MANAGER_PLAINTEXT_HOSTS`         | Comma-separated hostnames that may be reached over plain `http://` in addition to `localhost`, `127.0.0.1`, `::1` and `openmapx-data-manager` (the bare `data-manager` is refused). `DATA_MANAGER_URL` must otherwise be `https://`; credentials, path prefixes and query strings are always rejected.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Unset                                                                                          |
| `OPENMAPX_FETCH_JSON_MAX_BYTES`        | Ceiling in bytes for upstream JSON responses fetched by integrations that do not set their own limit. Lower it to tighten memory use, or raise it for a large regional feed; a raised value is logged once at first use.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | 8 MiB                                                                                          |
| `OPENMAPX_ALLOW_PRIVATE_FEED_HOSTS`    | Comma-separated hostnames (exact or `*.suffix`) that transit and mobility feed downloads may reach even though they resolve to a private address, for feed mirrors on a LAN. It applies to feed downloads only; the extension store, health checks and other server-side fetches still refuse private addresses.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Unset                                                                                          |
| `OPENMAPX_RELEASE`                     | Select `stable` (the default), `preview`, `main`, an exact version such as `v0.1.0-alpha.1`, a metadata `sha256:<64hex>` digest, or explicit `local` opt-out. `stable` follows promoted stable releases and fails, without falling back to a faster channel, until one is published; `preview` follows named prereleases; an instance that tracks `main` sets `OPENMAPX_RELEASE=main`. Missing selections fail. Existing valid overlays remain deliberate pins until reselected or cleared.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `stable`                                                                                       |
| `OPENMAPX_RELEASE_MANIFEST_REPOSITORY` | Trusted manifest repository without tag/digest. Its namespace must contain every one of the five images; forwarded to the operations agent.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `ghcr.io/openmapx/release-manifest`                                                            |
| `UPDATES_AUTOMATIC_CHECK`              | `false` (or `0`) turns off the daily update check, so the instance makes no scheduled request to the release registry; **Check now** still works. Also stored as the `updates.automaticCheck` administration setting; env always wins. See [Update check](upgrading.md#update-check).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Optional. Default `true`                                                                       |
| `OPENMAPX_ENABLED_SERVICES`            | Pin a specific service selection (comma- or space-separated) for CI/repeatable deploys. Wins over the `service-selection.json` written by the admin UI / CLI.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Optional. Default: `service-selection.json`                                                    |
| `OPENMAPX_DOCKER_CONFIG_DIR`           | Host directory holding Docker registry credentials, mounted into `ops-agent` at `/home/node/.docker` so pulls of built-in images can authenticate against private container registries (such as private GHCR images). Community images never receive these credentials: they are pulled with an empty Docker configuration and must be publicly pullable. The directory must be readable by the ops-agent UID.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Default `/root/.docker`                                                                        |
| `OPENMAPX_PROXY_NETWORK`               | Docker network of a reverse proxy the host already runs (a Traefik with the Docker provider that owns ports 80/443). When set, the bundled `traefik` service is never selected, every routed service also joins this network, and its labels name it as the network to route over. See [Behind an existing reverse proxy](./managing-services.md#behind-an-existing-reverse-proxy).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Optional. Default unset (bundled Traefik)                                                      |
| `OPENMAPX_PROXY_ENTRYPOINT`            | Entrypoint the routed services' Traefik labels use. Only an operator-run proxy reads the labels.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Default `websecure`                                                                            |
| `OPENMAPX_PROXY_CERT_RESOLVER`         | Certificate resolver the routed services' Traefik labels use.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Default `letsencrypt`                                                                          |
| `OPENMAPX_CONTAINER_LOGGING`           | Log driver of the containers whose manifest sets no `logging`. Unset or empty, they log with Docker's `local` driver, rotated at 20 MB per file and 5 files. `daemon` leaves the driver to the Docker daemon's own default (`/etc/docker/daemon.json`), for a host that ships logs through journald, syslog or a logging plugin. A value this release does not know also leaves it to the daemon, and `openmapx check` warns about it. A container picks up a change when it is recreated. See [Container log rotation](../administration/monitoring.md#container-log-rotation).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Optional. Default unset (`local`, rotated)                                                     |
| `OPENMAPX_EXTENSIONS_SUBNET`           | IPv4 subnet of the `openmapx-extensions` network, which `api`, `data-manager` and the community services granted `reachable-by-platform` share. The API never trusts forwarding headers from it, whatever `TRUST_PROXY_RANGES` says, so a community container cannot choose the client address that rate limits and the audit log see. Change it only when the default collides with a network the host already uses. It must be the first address of a private subnet between `/16` and `/28`, outside Docker's default bridge `172.17.0.0/16`; a `TRUST_PROXY_RANGES` entry inside it refuses the API's start. Each configuration render reads it from this file and writes the same value into the network and into the API's environment, so no service needs restarting first: the very next apply (`openmapx services start api`, or any apply from the admin pages) recreates the network and every container attached to it, `api`, `data-manager` and the community services granted `reachable-by-platform`. A shell variable of the same name has no effect. | Optional. Default `10.231.0.0/24`                                                              |
| `<SERVICE>_HOST_PORT`                  | Moves a service's published loopback port when the host already uses it, e.g. `DATA_MANAGER_HOST_PORT=14000`. A service that publishes several container ports takes `<SERVICE>_HOST_PORT_<CONTAINER_PORT>`. The CLI reaches the data-manager on `DATA_MANAGER_HOST_PORT`; move it there rather than setting `DATA_MANAGER_URL`, which `api` also reads.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Optional. Default: the manifest's port                                                         |

### Resource allow-lists

The ops-agent's administrative resource inventory defaults to Germany. Set
`OPENMAPX_ALLOWED_REGIONS` (for example `europe/germany,europe/france`) and
`OPENMAPX_ALLOWED_COUNTRIES` (for example `DE,FR`) to permit the regions/countries
you intend to manage through that surface, then recreate ops-agent. Setting
`OPENMAPX_REGION` or transit countries alone does not expand these allow-lists.

### Changing release selection

`stable` is the default. It selects the latest promoted stable release and fails,
without falling back to a faster channel, while none has been published. `preview`
follows named prereleases and fails if none exists. `main` selects the development
channel; an instance that tracks `main` sets `OPENMAPX_RELEASE=main` in `infra/docker/.env`. Changing configuration does not silently replace the applied release pins: inspect `openmapx compose release --status`, then use System → Updates or authenticated `update apply` after `compose release --check`. Bare selection is for bootstrap or exact-match recovery; clearing refuses while the running Data Manager uses the pinned image.

### Generated secret files and recovery

`compose render` creates platform files under `infra/docker/secrets/`, including
Redis authentication, distinct ops-agent tokens, offline-package signing,
erasure-journal, subject-export, and runner capability keys, and the API's
secrets key `secrets-key`: 32 random bytes as 43 base64url characters, mounted
only into `api` as `OPENMAPX_SECRETS_KEY_FILE`. It encrypts the credential
vault, personal timeline credentials and secret settings saved in the admin
panel; losing or changing it makes those values unreadable.
They belong to the deployment's user (`UID`), which the containers run as. Do not replace them as a
routine configuration refresh. Managed Dawarich credentials are provisioned
through its dedicated admin setup, not this renderer.

Ordinary volume backups do not include `.env`, this secret directory, the
configuration generations, or the erasure journal. Preserve required deployment
keys and recovery state through a protected operator recovery procedure; a
restored database needs the same `secrets-key` to decrypt its stored secrets. See
[Backup and restore](../administration/backup-and-restore.md) before testing a
restore or rotating encryption keys.

## Authentication & OAuth

Optional social-login providers. Each requires an OAuth app registered with the
provider.

| Variable                  | Description                                                                                                                                                                                           | Required / Default  |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| `OSM_CLIENT_ID`           | OpenStreetMap OAuth client id. Register at the [OSM OAuth applications page](https://www.openstreetmap.org/oauth2/applications).                                                                      | Optional. Commented |
| `OSM_CLIENT_SECRET`       | OpenStreetMap OAuth client secret.                                                                                                                                                                    | Optional. Commented |
| `MAPILLARY_CLIENT_ID`     | Mapillary OAuth client id. The same app can issue client access tokens for the imagery integrations. Register at the [Mapillary developer dashboard](https://www.mapillary.com/dashboard/developers). | Optional. Commented |
| `MAPILLARY_CLIENT_SECRET` | Mapillary OAuth client secret.                                                                                                                                                                        | Optional. Commented |

### Redirect URLs

Each provider redirects back to `<BETTER_AUTH_URL>/api/auth/callback/<provider>`.
Register exactly this URL with the provider: the OpenStreetMap application's
**Redirect URIs** and the Mapillary application's **Callback URL**. Sign-in
and account linking fail with any other path. OpenStreetMap shows "The
requested redirect URI is malformed or doesn't match the client redirect URI".
Mapillary sends the person to the registered URL, which then answers 404.

In Docker Compose, port 3001 has no direct host port binding; external traffic
routes through Traefik, so use your public domain (or localhost when running
without TLS):

```text
https://<DOMAIN>/api/auth/callback/openstreetmap
https://<DOMAIN>/api/auth/callback/mapillary
```

For a standalone local API dev setup (`pnpm dev`) that is:

```text
http://127.0.0.1:3001/api/auth/callback/openstreetmap
http://127.0.0.1:3001/api/auth/callback/mapillary
```

### Mobile app links

The installed app opens this site's links, and returns from its system-browser
sign-in, only when the site's association files name it. The **Well-Known
Files** service renders them from four settings, unset by default so that no app
is claimed:

| Variable                                        | Value                                                                |
| ----------------------------------------------- | -------------------------------------------------------------------- |
| `SERVICE_WELL_KNOWN_MOBILE_APPLE_TEAM_ID`       | Apple Team ID that signs the iOS app (ten characters)                |
| `SERVICE_WELL_KNOWN_MOBILE_IOS_BUNDLE_IDS`      | Comma-separated iOS bundle identifiers, e.g. `org.openmapx.app`      |
| `SERVICE_WELL_KNOWN_MOBILE_ANDROID_PACKAGES`    | Comma-separated Android application ids, e.g. `org.openmapx.app`     |
| `SERVICE_WELL_KNOWN_MOBILE_ANDROID_CERT_SHA256` | Comma-separated SHA-256 signing-certificate fingerprints (`AA:BB:…`) |

The same settings appear in the admin panel for the service. Set each
platform's pair together; a half-configured platform or a malformed value stops
the service with an error naming the setting. Development builds use the
`.dev` identifier (`org.openmapx.app.dev`) and their own signing certificate,
and complete sign-in only when those are listed too. See
[Mobile store operations](../developer/mobile-store-operations.md#verified-links).

## OpenStreetMap contributions

Lets a signed-in person publish a curated correction to an **existing**
OpenStreetMap element, or a public OSM note, using their own linked account. See
the [feature overview](../features/osm-contributions.md) and the
[developer notes](../developer/osm-contributions.md).

Both flags default to **off**. Nothing is written to OpenStreetMap until an
operator turns them on deliberately.

| Variable                                                 | Description                                                                                                              | Required / Default                                                         |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| `OSM_CONTRIBUTIONS_ENABLED`                              | Master flag. Controls whether the UI is discoverable and the contribution routes answer.                                 | Optional. `false`                                                          |
| `OSM_DIRECT_EDITING_ENABLED`                             | Independent kill switch for element writes. Turning it off does **not** convert a requested edit into a note.            | Optional. `false`                                                          |
| `OSM_API_URL`                                            | OpenStreetMap API origin.                                                                                                | Optional. `https://api.openstreetmap.org`                                  |
| `OSM_WEB_URL`                                            | OpenStreetMap website origin (element, changeset, note and editor links).                                                | Optional. `https://www.openstreetmap.org`                                  |
| `OSM_DISCOVERY_URL`                                      | OpenID discovery document used for authorization.                                                                        | Optional. `https://www.openstreetmap.org/.well-known/openid-configuration` |
| `OPENMAPX_VERSION`                                       | Value reported in each changeset's `created_by` tag, as `OpenMapX <version>`. 1 to 64 characters from `[A-Za-z0-9._+-]`. | Optional. The pinned release's version, otherwise `1.0`                    |
| `RATE_LIMIT_OSM_CONTRIBUTION_READ_MAX` / `_WINDOW_MS`    | Per-user capability/context/category reads.                                                                              | Optional. `60` / `600000`                                                  |
| `RATE_LIMIT_OSM_CONTRIBUTION_PREVIEW_MAX` / `_WINDOW_MS` | Per-user previews.                                                                                                       | Optional. `30` / `600000`                                                  |
| `RATE_LIMIT_OSM_CONTRIBUTION_PUBLISH_MAX` / `_WINDOW_MS` | Per-user direct publishes.                                                                                               | Optional. `10` / `600000`                                                  |
| `RATE_LIMIT_OSM_CONTRIBUTION_NOTE_MAX` / `_WINDOW_MS`    | Per-user note creations.                                                                                                 | Optional. `5` / `600000`                                                   |

### Registering the OAuth application

Contributions reuse the same OAuth app as OpenStreetMap sign-in
(`OSM_CLIENT_ID` / `OSM_CLIENT_SECRET`). Without **both** credentials the
feature reports itself disabled even if the flags are on. Its
redirect URL is the one under [Redirect URLs](#redirect-urls).

Ordinary sign-in requests only `openid read_prefs`. The write permissions
(`write_api`, `write_notes`) are requested incrementally, the first time someone
actually contributes.

OpenStreetMap only grants scopes that are registered on the application, so
enable all four permissions on it: **Sign in using OpenStreetMap** (`openid`),
**Read user preferences** (`read_prefs`), **Modify the map** (`write_api`) and
**Modify notes** (`write_notes`). Without the write permissions, sign-in keeps
working but contributing fails with an `invalid_scope` error from OSM. Adding
them later keeps the existing client ID and secret.

### Testing against the OpenStreetMap development API

The development instance is a **separate** OpenStreetMap deployment: it needs
its own OAuth application and its own test accounts, and those accounts must
accept that instance's Contributor Terms separately.

Change all three origins together:

```dotenv
OSM_API_URL=https://master.apis.dev.openstreetmap.org
OSM_WEB_URL=https://master.apis.dev.openstreetmap.org
OSM_DISCOVERY_URL=https://master.apis.dev.openstreetmap.org/.well-known/openid-configuration
```

Setting only `OSM_API_URL` while leaving the production website and discovery
URLs is **invalid** and rejected at startup because it mixes production identity
with development data. The API also refuses credentials, query strings,
fragments and non-HTTP(S) schemes in any of the three.

Never point a deployment that has the flags on at production OpenStreetMap for
testing.

### Public feature discovery

The public `/api/capabilities` response carries a single bounded bit,
`features.osmContributions`, which is true only when the master flag **and**
OAuth configuration are set. It never exposes the direct-write kill switch or
anyone's linked-account state.

### Token storage and the auth secret

Provider OAuth tokens are **encrypted at rest** using the deployment's
`BETTER_AUTH_SECRET`. Keep that secret protected and stable: rotating it
intentionally makes existing stored tokens undecryptable, and affected users
must re-link their OpenStreetMap (or other OAuth) account.

### Redis

Redis is recommended but not required. It backs the short submission lock and
the idempotency record. Without it, a bounded in-memory fallback is used, which
is correct for a single instance. Contribution safety does not depend on Redis
in either case; writes also require the exact OpenStreetMap element version.

## Map style & tiles

Tile-source selection and keys. The `NEXT_PUBLIC_*` values (except
`NEXT_PUBLIC_API_URL`) are read per-request via the web app's `EnvProvider`, so
runtime changes reach both server and client components without a rebuild.

The default map style is the bundled OpenMapX style. If self-hosted tile URLs
are not configured and TileServer GL is not enabled, `auto` uses MapTiler with
a configured server-side key and OpenFreeMap without one. The hosted preference
is configurable in Admin Settings → Map; `BASEMAP_PROVIDER` overrides admin. Set `NEXT_PUBLIC_TILES_URL` and
`NEXT_PUBLIC_MAP_STYLE_URL` to run the base map fully on your own tile stack.

| Variable                                    | Description                                                                                                                                                                                                                                                                                   | Required / Default  |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| `NEXT_PUBLIC_STYLE_PROVIDER`                | Selects the style. `openmapx` (default) uses the bundled light/dark styles. `maptiler` loads a complete hosted style only when MapTiler is the resolved vector provider. Self-hosted and OpenFreeMap vectors always use the owned styles.                                                     | Default `openmapx`  |
| `BASEMAP_PROVIDER`                          | Hosted vector preference: `auto` (MapTiler with a configured key, OpenFreeMap without one), `openfreemap`, or `maptiler`. Env > admin > auto; an invalid value stops the API from starting. Self-hosted tiles always win. Reload after admin changes.                                         | Optional. Commented |
| `MAPTILER_API_KEY`                          | MapTiler Cloud API key for the hosted style/tile fallback and MapTiler layers. Also settable in `/admin/settings/map`. Leave commented to manage from the admin UI; uncomment to lock a value (env wins).                                                                                     | Optional. Commented |
| `MAPTILER_DAILY_REQUEST_LIMIT`              | Optional daily cap on MapTiler requests for all clients: assets the `/api/maptiler` proxy fetches and MapTiler geocoding on `MAPTILER_API_KEY` share it. A geocoding key that repeats an admin-saved map key is not charged. The proxy can carry the whole basemap; size it for all visitors. | Optional. Unset     |
| `NEXT_PUBLIC_MAP_STYLE_URL`                 | Glyph server base URL; the owned style appends `/fonts/{fontstack}/{range}.pbf`. Built-in TileServer GL supplies this automatically. Does not select the vector provider.                                                                                                                     | Optional. Commented |
| `NEXT_PUBLIC_TILES_URL`                     | Self-hosted TileJSON URL used as the vector source by the OpenMapX style. Always wins over hosted selection. If omitted, enabled TileServer GL is discovered on the web origin (not the API origin), otherwise the selected hosted source is used.                                            | Optional. Commented |
| `NEXT_PUBLIC_TRAFFIC_TILE_URL_TEMPLATE`     | Override URL template for the traffic raster layer.                                                                                                                                                                                                                                           | Optional. Commented |
| `NEXT_PUBLIC_CYCLOSM_TILE_URL_TEMPLATE`     | Override URL template for the CyclOSM layer.                                                                                                                                                                                                                                                  | Optional. Commented |
| `NEXT_PUBLIC_TERRAIN_DEM_TILEJSON_URL`      | Override DEM TileJSON URL. Defaults to proxied Mapterhorn for self-hosted/OpenFreeMap tiles, or proxied MapTiler with MapTiler vectors.                                                                                                                                                       | Optional. Commented |
| `NEXT_PUBLIC_TERRAIN_DEM_TILE_URL_TEMPLATE` | Optional `{z}/{x}/{y}` tile URL for browser-generated contours from a custom DEM. Otherwise, read from TileJSON. Use a local URL to keep tile requests on your own origin.                                                                                                                    | Optional. Commented |
| `NEXT_PUBLIC_TERRAIN_DEM_ENCODING`          | Custom DEM encoding: `mapbox` (default) or `terrarium`.                                                                                                                                                                                                                                       | Optional. Commented |
| `NEXT_PUBLIC_TERRAIN_CONTOUR_TILEJSON_URL`  | Optional vector contour TileJSON with MapTiler-compatible `contour` lines; overrides generated contours.                                                                                                                                                                                      | Optional. Commented |
| `NEXT_PUBLIC_TERRAIN_ATTRIBUTION_NAME`      | Visible terrain-data provider credit; defaults to `© Mapterhorn` for self-hosted/OpenFreeMap tiles or `© MapTiler` with MapTiler vectors.                                                                                                                                                     | Optional. Commented |
| `NEXT_PUBLIC_TERRAIN_ATTRIBUTION_URL`       | URL for the terrain-data provider credit. Defaults to the corresponding provider's attribution page.                                                                                                                                                                                          | Optional. Commented |

The current `web` manifest does not forward
`NEXT_PUBLIC_TERRAIN_DEM_TILE_URL_TEMPLATE` or `NEXT_PUBLIC_TERRAIN_DEM_ENCODING`.
Those runtime options require explicit container wiring; adding them to `.env`
alone does not apply them in the managed stack. See
[Relief and contours](../guides/map-tiles.md#relief-and-contours).

## Street-level imagery

Mapillary uses a server-side access token. Coverage, metadata, and panorama
assets are proxied, so the token is never shipped in the browser bundle.

| Variable                                                  | Description                                                                                                                                                  | Required / Default                              |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------- |
| `INTEGRATION_STREET_LEVEL_IMAGERY_MAPILLARY_ENABLED`      | Enable the Mapillary coverage overlay and imagery viewer. Review its Terms before opting in.                                                                 | Optional. Default `false`                       |
| `INTEGRATION_STREET_LEVEL_IMAGERY_MAPILLARY_ACCESS_TOKEN` | Server-side Mapillary client access token for the coverage overlay and imagery viewer.                                                                       | Optional. Default unset                         |
| `INTEGRATION_PHOTOS_MAPILLARY_ACCESS_TOKEN`               | Server-side Mapillary client access token for photos on place panels.                                                                                        | Optional. Default unset                         |
| `INTEGRATION_STREET_LEVEL_IMAGERY_PROVIDER`               | Optional comma-separated provider ids that pin the active set and its priority order, such as `panoramax,mapillary`. Only enabled providers can participate. | Optional. Default unset (all enabled providers) |

The same access token can be configured for both Mapillary integrations. Set it
on each integration's **Credentials** tab in the admin panel, or supply both
environment variables above. Imagery and coverage are proxied through the API;
the tokens stay server-side. See [Street-level imagery](../features/street-level-imagery.md)
for the opt-in and provider configuration details.

## Backend endpoint overrides

Self-hosted backends are normally resolved from the service registry. These
settings support backends outside the Compose stack. The routing and geocoding
adapters resolve a selected local service **before** their configured endpoint.
To use an external engine through those adapters, remove the matching local
service from the selection and recreate `api`. Within integration config,
environment values take precedence over admin values. Direct helpers using
`OSRM_URL`, `OVERPASS_URL`, and similar variables have separate resolution paths.

| Variable                            | Description                                                                                                                                                                                                                                                                                                                                                                                                  | Required / Default                                   |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------- |
| `INTEGRATION_ROUTING_OSRM_ENDPOINT` | OSRM endpoint for the routing provider (car routing). Usually unset; a co-deployed `osrm` service is auto-resolved over the internal network.                                                                                                                                                                                                                                                                | Optional. Default unset                              |
| `OSRM_URL`                          | OSRM endpoint used by the `api` road-snap helper (distinct from the routing provider above). Usually unset; the co-deployed `osrm` service is used.                                                                                                                                                                                                                                                          | Optional. Default unset                              |
| `VALHALLA_URL`                      | Valhalla endpoint for elevation and road-snap (bus). The default targets Stadia Maps' hosted Valhalla, which requires `VALHALLA_API_KEY`; a self-hosted Valhalla needs no key. The routing **provider** (directions, isochrones) resolves separately via the co-deployed `valhalla` service, `INTEGRATION_ROUTING_VALHALLA_ENDPOINT`, then this variable; its key is `INTEGRATION_ROUTING_VALHALLA_API_KEY`. | Optional. `https://api.stadiamaps.com`               |
| `VALHALLA_API_KEY`                  | API key for the hosted Valhalla above (account at [stadiamaps.com](https://stadiamaps.com/)). Leave blank for a self-hosted Valhalla.                                                                                                                                                                                                                                                                        | Optional. Default unset                              |
| `MOTIS_URL`                         | Self-hosted MOTIS endpoint for transit, live vehicles, stop search, and rentals. Set automatically when the `motis` service is selected; over the internal network MOTIS listens on `8080` (`8081` is only the host-loopback mapping). Leave unset without a self-hosted MOTIS: transit then runs on the public Transitous API directly.                                                                     | Optional. Commented `http://openmapx-motis:8080`     |
| `OVERPASS_URL`                      | Overpass base URL when no local `osm-query` engine is enabled. An explicit URL has no implicit mirror. Both public hosts require [public access](#osm-query-engines).                                                                                                                                                                                                                                        | API container default `https://overpass-api.de`      |
| `NOMINATIM_URL`                     | Nominatim endpoint for station reverse-geocoding (bike / scooter / car sharing).                                                                                                                                                                                                                                                                                                                             | Optional. Commented `http://openmapx-nominatim:8080` |
| `TRANSITOUS_URL`                    | Transitous endpoint for rental POIs used by shared-mobility integrations.                                                                                                                                                                                                                                                                                                                                    | Optional. `https://api.transitous.org`               |

## Regional defaults

Default regions and country filters used by the CLI and selected services, so
you can keep them here instead of repeating CLI flags. A region passed on the
command line overrides the env value for that invocation.

| Variable                               | Description                                                                                                                                                                                                                                                                  | Required / Default                     |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| `OPENMAPX_REGION`                      | Shared default OSM region for selectors like `openmapx data download osm`, `services build`, and `data convert overpass`.                                                                                                                                                    | Optional. Commented `europe/germany`   |
| `OSRM_REGION`                          | Per-service OSRM build region (wins over `OPENMAPX_REGION` for that target).                                                                                                                                                                                                 | Optional. Commented                    |
| `OTP_REGION`                           | Per-service OTP build region.                                                                                                                                                                                                                                                | Optional. Commented                    |
| `MOTIS_REGION`                         | OSM extract the transit sync points MOTIS's generated configuration at (its `osm:` line), such as `europe/germany`, when it should differ from `OPENMAPX_REGION`. Unset uses `OPENMAPX_REGION`. It does not select a build: MOTIS has none.                                  | Optional. Commented `europe/germany`   |
| `PELIAS_REGION`                        | Per-service Pelias build region.                                                                                                                                                                                                                                             | Optional. Commented                    |
| `TILESERVER_REGION`                    | Per-service TileServer GL build region.                                                                                                                                                                                                                                      | Optional. Commented                    |
| `TILESERVER_BASEMAP`                   | `hosted` builds and serves only the 3D view's street detail, so OpenFreeMap or MapTiler stays the base map with street detail on top; `build` (or unset) also builds the base map. Read by the tile build.                                                                   | Optional. Commented `hosted`           |
| `OVERPASS_REGION`                      | Per-service Overpass build region.                                                                                                                                                                                                                                           | Optional. Commented                    |
| `PLANETILER_JAVA_TOOL_OPTIONS`         | JVM options for the TileServer MBTiles build, e.g. `-Xmx8g`. The default heap is half the input PBF (at least 2 GB), or `-Xmx30g` for the planet.                                                                                                                            | Optional. Commented                    |
| `PLANETILER_WORK_DIR`                  | Host directory for Planetiler's downloaded sources and temp files. Its temp files run to several times the PBF, so point it at a disk with room.                                                                                                                             | Optional. Default `data/planetiler`    |
| `OTP_BUILD_JAVA_TOOL_OPTIONS`          | JVM options for the OTP graph build (not the runtime container).                                                                                                                                                                                                             | Optional. Default `-Xmx24g`            |
| `TRANSITOUS_COUNTRIES`                 | Country filter (e.g. `de,at,ch`) for `data sync` and MOTIS Transitous config generation. With the default `regional-assisted` profile the data-manager refuses to start without it (or `MOTIS_FEED_ALLOW_LIST`), even when no transit engine is enabled.                     | **Required** for regional profiles     |
| `INTEGRATION_GEOCODING_PROVIDER_ORDER` | Comma-separated integration ids of the geocoders to ask, tried left to right, for example `geocoding-photon,geocoding-maptiler`. Only listed geocoders are asked; an id that names no loaded geocoder is skipped. An installed geocoder is listed by its own integration id. | Optional. Default `geocoding-maptiler` |
| `PHOTON_REGION`                        | Runtime download region for the self-hosted Photon index.                                                                                                                                                                                                                    | Default `planet`                       |

The built-in geocoder ids that `INTEGRATION_GEOCODING_PROVIDER_ORDER` accepts
are `geocoding-maptiler`, `geocoding-photon`, `geocoding-nominatim`,
`geocoding-pelias`, `geocoding-motis`, `geocoding-entur` and `geocoding-db-ris`.

Global ambient preparation/publication also forwards `AMBIENT_PLANET_MAX_PLACES`,
`AMBIENT_PLANET_RESERVE_BYTES`, `OVERTURE_DUCKDB_MEMORY_MB`,
`OVERTURE_DUCKDB_THREADS`, `OVERTURE_DUCKDB_TEMP_MB` and
`OSMIUM_PLANET_INDEX_ESTIMATE_BYTES` into data-manager. Their defaults, validation
and separate container/disk sizing requirements are documented in the
[global publication resource table](../developer/ambient-places-publication.md#resource-sizing-and-configuration).

## Service tuning

These variables are forwarded by service manifests. Set limits for your measured
workload; a manifest default is not a hardware sizing guarantee.

| Variable                                           | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Required / Default                                          |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `POSTGIS_MEMORY`                                   | Memory limit of the `postgis` container. The database takes a quarter of it as its buffer pool and plans with the rest as cache. A host running a write-heavy installed extension (such as OpenConditions) writes to the database continuously; give it room (for example `16g`) so its working set stays in memory instead of being read from disk again for every query. Apply with `openmapx services start postgis`, which restarts the database.                                                                         | Default `2g`                                                |
| `POSTGIS_SHARED_BUFFERS`                           | Buffer pool size in place of the quarter of `POSTGIS_MEMORY`, as `kB`, `MB` or `GB` (for example `16GB`). A database whose changing pages outgrow the pool writes the same pages out again and again; raise it when the background writer and evictions dominate `pg_stat_io` writes. Keep it well below `POSTGIS_MEMORY`. Restarts the database.                                                                                                                                                                             | Default a quarter of `POSTGIS_MEMORY`                       |
| `POSTGIS_WORK_MEM`                                 | Memory a sort or hash may use before it spills to temporary files, as `kB`, `MB` or `GB` (for example `64MB`). Spills are counted in `temp_bytes` of `pg_stat_database`, not in `pg_stat_io`. Each running query may use it several times over.                                                                                                                                                                                                                                                                               | Default PostgreSQL's `4MB`                                  |
| `POSTGIS_DIAGNOSTICS`                              | Opt in to preserving existing preload libraries and adding `pg_stat_statements`; initialize first with diagnostics disabled and rehearse activation. See [PostgreSQL diagnostics](./managing-services.md#postgresql-workload-diagnostics).                                                                                                                                                                                                                                                                                    | Default `false`                                             |
| `POSTGIS_TRACK_IO_TIMING`                          | Separate I/O-timing opt-in; measure overhead before activation.                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Default `false`                                             |
| `POSTGIS_MAX_WAL_SIZE`                             | Write-ahead log PostgreSQL keeps between checkpoints. A checkpoint writes every changed page out again, and the first change to a page after it logs the whole page, so a busy database with too little WAL checkpoints every minute or faster and writes many times its changes to disk. Costs up to this much disk under `pg_wal`.                                                                                                                                                                                          | Default `4GB`                                               |
| `POSTGIS_CHECKPOINT_TIMEOUT`                       | Time between PostgreSQL's timed checkpoints (`5min` to `1d`). A page changed many times between two checkpoints is written to disk once, and logged whole only after the first change, so a database that rewrites the same rows all the time (live readings) writes far less with a longer interval. After a crash, recovery replays the WAL written since the last checkpoint, which takes longer the longer the interval. Raise `POSTGIS_MAX_WAL_SIZE` with it, or checkpoints start early when the WAL reaches that size. | Default `15min`                                             |
| `MARTIN_DB_PASSWORD`                               | Password of `openmapx_tiles`, the database role the Martin tile server logs in as. The role can call the tile functions in the `tiles` schema and read no table. PostGIS applies the password on every start; without it the role cannot log in. Generate with `openssl rand -hex 32`.                                                                                                                                                                                                                                        | Required when Martin is enabled                             |
| `NOMINATIM_DB_PASSWORD`                            | Password of the database bundled in the Nominatim container; Nominatim never receives `POSTGRES_PASSWORD`. It must differ from `POSTGRES_PASSWORD` and be at least 24 characters. The image applies it when it first imports its database, so an existing import keeps its previous password until Nominatim is imported again. Generate with `openssl rand -hex 32`.                                                                                                                                                         | Required when Nominatim is enabled                          |
| `NOMINATIM_THREADS`                                | Import/query thread count for the self-hosted Nominatim geocoder.                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Default `8`                                                 |
| `NOMINATIM_IMPORT_WIKIPEDIA`                       | Import Wikipedia importance scores during the Nominatim build.                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Default `true`                                              |
| `NOMINATIM_IMPORT_GB_POSTCODES`                    | Import GB postcodes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Default `false`                                             |
| `NOMINATIM_IMPORT_US_POSTCODES`                    | Import US postcodes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Default `false`                                             |
| `NOMINATIM_REPLICATION_URL`                        | Diff feed Nominatim follows. The default suits a planet import; a regional import must follow its extract's own feed (for Germany `https://download.geofabrik.de/europe/germany-updates/`; the admin panel's OSM card shows the feed the downloaded extract names), or the planet diffs pull changes from everywhere into the regional database. Takes effect when Nominatim is recreated.                                                                                                                                    | Default `https://planet.openstreetmap.org/replication/day`  |
| `NOMINATIM_UPDATE_MODE`                            | Whether Nominatim applies that feed: `continuous` keeps applying it, `catch-up` applies everything published and stops, `once` applies one batch per start, `none` applies nothing, so search stays at the import's date.                                                                                                                                                                                                                                                                                                     | Default `none`                                              |
| `NOMINATIM_REPLICATION_UPDATE_INTERVAL`            | How often the feed publishes diffs, in seconds.                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Default `86400`                                             |
| `NOMINATIM_REPLICATION_RECHECK_INTERVAL`           | How long Nominatim waits before asking again when the feed has nothing new, in seconds.                                                                                                                                                                                                                                                                                                                                                                                                                                       | Default `900`                                               |
| `OVERPASS_SPACE`                                   | Overpass dispatcher available-RAM budget in bytes, not database disk capacity. The 100 GiB default exceeds the 32 GiB container ceiling; tune together with worker concurrency.                                                                                                                                                                                                                                                                                                                                               | Default `107374182400` (~100 GiB)                           |
| `OVERPASS_FASTCGI_PROCESSES`                       | Number of Overpass FastCGI worker processes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Default `4`                                                 |
| `OVERPASS_DIFF_URL`                                | Replication feed Overpass applies daily. The default suits a planet import; a regional import must follow its extract's own feed (for Germany `https://download.geofabrik.de/europe/germany-updates/`), or the planet diffs pull changes from everywhere into the regional database.                                                                                                                                                                                                                                          | Default `https://planet.openstreetmap.org/replication/day/` |
| `OVERPASS_ALLOW_DUPLICATE_QUERIES`                 | Whether Overpass's dispatcher runs a query string again while it runs or ran moments ago. With `no` it answers such a repeat with a `duplicate_query` error page for about 30 seconds. Takes effect when Overpass is recreated.                                                                                                                                                                                                                                                                                               | Default `yes`                                               |
| `MOTIS_OPERATIONS_PROFILE`                         | Transit operations profile (`regional-assisted`, `regional-sovereign`, `planet`).                                                                                                                                                                                                                                                                                                                                                                                                                                             | Default `regional-assisted`                                 |
| `MOTIS_FREE_DISK_BYTES`                            | Override for the free-disk measurement used by preflight. Leave unset for the actual filesystem value.                                                                                                                                                                                                                                                                                                                                                                                                                        | Optional. Default unset                                     |
| `MOTIS_IMPORT_TIMEOUT_MS`                          | Timeout for MOTIS initial import.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Default `1800000` (30 min)                                  |
| `MOTIS_PROMOTE_RESTART_TIMEOUT_MS`                 | Timeout for promoted MOTIS restart.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Default `3600000` (1 hr)                                    |
| `MOTIS_PROMOTE_RESTART_POLL_INTERVAL_MS`           | Polling interval for promoted MOTIS restart.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Default `5000` ms                                           |
| `MOTIS_ROUTE_SHAPES`                               | Shape synthesis behavior (`missing` or `all`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Optional. Default unset                                     |
| `MOTIS_ELEVATORS_URL`                              | Station elevator live status feed URL.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Optional. Default unset                                     |
| `MOTIS_ELEVATORS_AUTH`                             | Authorization header/token for elevator feed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Optional. Default unset                                     |
| `MOTIS_OSR_FOOTPATH`                               | Footpath routing calculation on OpenStreetMap graphs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Default `true`                                              |
| `MOTIS_TILES`                                      | MOTIS internal vector tile rendering toggle.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Optional. Default unset                                     |
| `MOTIS_INCREMENTAL_RT_UPDATE`                      | Toggle incremental real-time transit schedule updates.                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Optional. Default unset                                     |
| `TRAFFIC_VALHALLA_URL`                             | Valhalla endpoint data-manager traces road-condition spans against, to narrow a closure to the exact graph edges it covers. Must be the co-deployed Valhalla holding this deployment's traffic graph; deliberately separate from `VALHALLA_URL`, which may point at a hosted endpoint.                                                                                                                                                                                                                                        | Default `http://openmapx-valhalla:8002`                     |
| `OPENMAPX_CAPABILITY_ENDPOINTS`                    | JSON map of resolved capability providers rendered into `data-manager` by the platform (for example `road-conditions-feed`, with each service's internal URL and optional secret-token file path). Set by the platform when rendering Compose; do not set this manually in `.env`.                                                                                                                                                                                                                                            | Platform-managed                                            |
| `TRAFFIC_LIVE_CRON`                                | Cron schedule for the live-traffic cycle that writes speeds, speed caps and closures into `traffic.tar`. Set to `disabled`, `off` or `false` to turn the cycle off.                                                                                                                                                                                                                                                                                                                                                           | Default `*/2 * * * *`                                       |
| `TRAFFIC_CONDITIONS_STALE_MS`                      | How long the last good conditions set is reused while `/segments/conditions.json` keeps failing. Past this age the closures are dropped and routes carry no live closure data until a fetch succeeds.                                                                                                                                                                                                                                                                                                                         | Default `600000` (10 min)                                   |
| `TRUST_PROXY_RANGES`                               | IP ranges trusted by Fastify for reverse-proxy headers. The extensions network (`OPENMAPX_EXTENSIONS_SUBNET`) is never trusted.                                                                                                                                                                                                                                                                                                                                                                                               | Default `uniquelocal`                                       |
| `OPENMAPX_API_NODE_OPTIONS`                        | Node.js memory options for the `api` container.                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Default `--max-old-space-size=1536`                         |
| `RATE_LIMIT_INTEGRATION_INGRESS_MAX`               | Per-client admission budget for `POST`, `PUT`, `PATCH` and `DELETE` requests to integration-provided routes. The API charges it before parsing the body; a permitted matched request also consumes its declared request tier. `GET` and `HEAD` do not use this bucket.                                                                                                                                                                                                                                                        | Default `60`                                                |
| `RATE_LIMIT_INTEGRATION_INGRESS_WINDOW_MS`         | Refill window for the integration body-ingress admission budget.                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Default `60000` (1 min)                                     |
| `RATE_LIMIT_PUBLIC_MAX`                            | Per-client budget for every API route without a tighter tier. Clients are keyed by IPv4 address or IPv6 /64, read through `TRUST_PROXY_RANGES` only.                                                                                                                                                                                                                                                                                                                                                                          | Default `600`                                               |
| `RATE_LIMIT_PUBLIC_WINDOW_MS`                      | Refill window for the public budget.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Default `60000` (1 min)                                     |
| `RATE_LIMIT_TILE_MAX`                              | Per-client budget for map tiles, the MapTiler and traffic proxies and offline glyphs, which arrive in bursts of 30 to 60 per viewport change.                                                                                                                                                                                                                                                                                                                                                                                 | Default `1800`                                              |
| `RATE_LIMIT_TILE_WINDOW_MS`                        | Refill window for the tile budget.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Default `60000` (1 min)                                     |
| `RATE_LIMIT_EXPENSIVE_MAX`                         | Per-client budget for routes that fan out to costly upstreams: place details, image proxy, isochrones, route optimization, EV plans, transit plans, reverse geocoding, personal data export.                                                                                                                                                                                                                                                                                                                                  | Default `60`                                                |
| `RATE_LIMIT_EXPENSIVE_WINDOW_MS`                   | Refill window for the expensive budget.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Default `60000` (1 min)                                     |
| `RATE_LIMIT_AUTH_MAX`                              | Per-client budget for `/api/auth` requests, including sign-in, sign-up and OAuth token exchange. GET requests for `get-session`, `.well-known/*`, `jwks` and `oauth2/userinfo` use the public budget. Better Auth also applies its own limits.                                                                                                                                                                                                                                                                                | Default `10`                                                |
| `RATE_LIMIT_AUTH_WINDOW_MS`                        | Refill window for the auth budget.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Default `60000` (1 min)                                     |
| `RATE_LIMIT_UNMATCHED_MAX`                         | Per-client budget for requests that match no API route. It is separate from every other tier, so a scanner or a stale client is capped without spending the client's real budget, and no unrouted request is unlimited.                                                                                                                                                                                                                                                                                                       | Default `120`                                               |
| `RATE_LIMIT_UNMATCHED_WINDOW_MS`                   | Refill window for the unmatched-route budget.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Default `60000` (1 min)                                     |
| `RATE_LIMIT_TYPEAHEAD_MAX`                         | Per-client budget for integration routes called while the user types: geocoding autocomplete and forward geocoding. It is separate from the expensive tier, so typing never spends the routing or place-detail budget.                                                                                                                                                                                                                                                                                                        | Default `240`                                               |
| `RATE_LIMIT_TYPEAHEAD_WINDOW_MS`                   | Refill window for the typeahead budget.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Default `60000` (1 min)                                     |
| `RATE_LIMIT_ROUTING_MAX`                           | Per-client budget for directions (`/directions`, `/directions/schedule`). Sized so a navigating client re-checking route-stop detours every 500 m, plus ordinary route planning, never reaches it. Separate from the expensive tier.                                                                                                                                                                                                                                                                                          | Default `240`                                               |
| `RATE_LIMIT_ROUTING_WINDOW_MS`                     | Refill window for the routing budget.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Default `60000` (1 min)                                     |
| `RATE_LIMIT_IMAGE_PROXY_MAX_BYTES`                 | Per-client image-proxy byte budget over the configured window. Valid upstream `Content-Length` values reserve capacity early, but only bytes actually streamed remain charged.                                                                                                                                                                                                                                                                                                                                                | Default `134217728` (128 MiB)                               |
| `RATE_LIMIT_IMAGE_PROXY_WINDOW_MS`                 | Refill window for the per-client image-proxy byte budget.                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Default `60000` (1 min)                                     |
| `RATE_LIMIT_IMAGE_PROXY_MAX_CONCURRENT_PER_CLIENT` | Maximum simultaneous image-proxy upstream streams for one network client.                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Default `16`                                                |
| `RATE_LIMIT_IMAGE_PROXY_MAX_CONCURRENT_GLOBAL`     | Maximum simultaneous image-proxy upstream streams in one API process.                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Default `64`                                                |

## Traffic & extra tile providers

Keys and overrides for the `api` traffic and tile proxies.

| Variable                                    | Description                                                                                    | Required / Default                     |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------- | -------------------------------------- |
| `TRAFFIC_PROVIDER`                          | Traffic data provider.                                                                         | Default `tomtom`                       |
| `TOMTOM_TRAFFIC_KEY`                        | TomTom Flow tile-proxy key. Sign up at [developer.tomtom.com](https://developer.tomtom.com/).  | Optional. Default unset                |
| `TOMTOM_TRAFFIC_URL`                        | TomTom API base URL.                                                                           | Optional. `https://api.tomtom.com`     |
| `TOMTOM_TRAFFIC_VERSION`                    | TomTom Flow API version.                                                                       | Optional. Commented `4`                |
| `TOMTOM_TRAFFIC_STYLE`                      | TomTom Flow tile style.                                                                        | Optional. Commented `relative-delay`   |
| `TOMTOM_TRAFFIC_TILE_SIZE`                  | TomTom tile size in pixels.                                                                    | Optional. Commented `256`              |
| `TOMTOM_TRAFFIC_THICKNESS`                  | TomTom Flow line thickness.                                                                    | Optional. Commented `2`                |
| `TOMTOM_TRAFFIC_DAILY_REQUEST_LIMIT`        | TomTom tiles fetched per day across all clients.                                               | Optional. `50000`                      |
| `THUNDERFOREST_API_KEY`                     | Thunderforest OpenCycleMap key (key from [thunderforest.com](https://www.thunderforest.com/)). | Optional. Default unset                |
| `CYCLOSM_TILE_URL`                          | Override URL for the CyclOSM tile proxy.                                                       | Optional. Commented                    |
| `WAYMARKED_CYCLING_TILE_URL`                | Override URL for the Waymarked Trails cycling layer.                                           | Optional. Commented                    |
| `TRAFFIC_EXTRACT_CRON`                      | Cron schedule for extracting Valhalla traffic CSVs.                                            | Default `0 5 * * *` (daily, 05:00 UTC) |
| `NEXT_PUBLIC_TRAFFIC_MIN_ZOOM`              | Minimum zoom level where traffic overlays render in the frontend.                              | Default `6`                            |
| `INTEGRATION_STREET_LEVEL_IMAGERY_PROVIDER` | Preferred order for street-level imagery providers (`panoramax,mapillary`).                    | Optional. Default unset                |
| `OPENMAPTILES_FONTS_URL`                    | Custom source archive URL for downloading glyph font stacks.                                   | Optional. Default upstream             |

## Email

Used for email verification, password reset, and email-change flows. The provider is
auto-detected by priority: **EmailLabs > Lettermint > SMTP**. These are also
settable in `/admin/settings/email`; env always wins. Passwords, keys and tokens
saved there are stored encrypted with the API's secrets key, never in clear.
Each send, including a test email, selects the provider and reads its settings
from one database snapshot. Save related changes together in one request.

Authentication mail that anyone can trigger for any address (sign-up
verification, verification resends, password reset and email-change codes) is
limited to 10 messages per mailbox per hour. The count lives in Valkey under a
hash of the address, and spellings that reach the same mailbox (case, `+tag`,
Gmail dots) share one count. Beyond the limit those requests still answer
exactly as usual, so a response never shows whether the limit was reached or
the address has an account. Privacy request notifications, privacy identity
challenges and mail an administrator sends (invitations, password setup) are
neither counted nor limited, and neither is the administrator test email. When
Valkey cannot answer within a second, the message is sent uncounted and a
warning is logged, so a Valkey outage does not silently stop account recovery;
the per-IP authentication limits still apply.

If the API cannot decrypt a stored credential for deferred authentication mail,
the warning names the selected provider and error class. It omits the recipient,
message contents, credentials and error text.

| Variable                           | Description                                                                                                                                                             | Required / Default           |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| `EMAIL_FROM_ADDRESS`               | Sender address, e.g. `OpenMapX <noreply@openmapx.example.com>`.                                                                                                         | Optional. Commented          |
| `EMAILLABS_APP_KEY`                | EmailLabs app key ([emaillabs.io](https://emaillabs.io), provider account).                                                                                             | Optional. Commented          |
| `EMAILLABS_SECRET_KEY`             | EmailLabs secret key.                                                                                                                                                   | Optional. Commented          |
| `EMAILLABS_SMTP_ACCOUNT`           | EmailLabs SMTP account.                                                                                                                                                 | Optional. Commented          |
| `LETTERMINT_API_TOKEN`             | Lettermint API token ([lettermint.co](https://lettermint.co), provider account).                                                                                        | Optional. Commented          |
| `SMTP_HOST`                        | SMTP server hostname. The SMTP test requires an explicit host, including for localhost.                                                                                 | Optional. Commented          |
| `SMTP_PORT`                        | SMTP port.                                                                                                                                                              | Optional. Commented `587`    |
| `SMTP_SECURITY`                    | Connection security: `starttls` upgrades the connection and refuses to send unencrypted (port 587), `tls` encrypts from the start (port 465), `none` sends unencrypted. | Optional. Default `starttls` |
| `SMTP_USER`                        | SMTP username.                                                                                                                                                          | Optional. Commented          |
| `SMTP_PASSWORD`                    | SMTP password.                                                                                                                                                          | Optional. Commented          |
| `AUTH_EMAIL_VERIFICATION_REQUIRED` | Require new accounts to verify their email address. Also settable in `/admin/settings/authentication`.                                                                  | Optional. Default `true`     |

## Transitous & cron

Schedules and tuning for the daily Transitous transit-data sync.

| Variable                                                                                  | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Required / Default                                         |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------- |
| `TRANSIT_SOURCE`                                                                          | How the Transitous dataset is obtained: `mirror` (default; download the prebuilt community bundle) or `build` (assemble it locally from feeds). See [Transit engines](../guides/transit-engines.md).                                                                                                                                                                                                                                                                                 | Optional. Default `mirror`                                 |
| `TRANSITOUS_ARTIFACT_BASE_URL`                                                            | Base URL the `mirror` mode pulls the prebuilt Transitous artifact from.                                                                                                                                                                                                                                                                                                                                                                                                              | Optional. Default unset (upstream)                         |
| `TRANSITOUS_API_KEYS_PATH`                                                                | Host/container path to Transitous secret API keys file for restricted feeds.                                                                                                                                                                                                                                                                                                                                                                                                         | Default `/config/transitous/api-keys.json`                 |
| `TRANSITOUS_FEEDS_OVERLAY_PATH`                                                           | Host/container path to feeds overlay configuration file.                                                                                                                                                                                                                                                                                                                                                                                                                             | Default `/data/overrides/feeds-overlay.json`               |
| `TRANSITOUS_SYNC_CRON`                                                                    | Cron schedule for the daily Transitous sync. Leaving it unset (or empty) uses the built-in `0 3 * * *`; set it to `disabled` (or `off`/`false`) to turn it off (e.g. on a staging host where you trigger manually).                                                                                                                                                                                                                                                                  | Optional. Commented `0 3 * * *`                            |
| `TRANSITOUS_STALENESS_CHECK_CRON`                                                         | Cron schedule for the staleness sweep that flags feeds that have stopped updating. Set to `disabled` (or `off`/`false`) to turn it off.                                                                                                                                                                                                                                                                                                                                              | Optional. Commented `0 4 * * *`                            |
| `TRANSITOUS_FEED_PROXY_RELOAD_CRON`                                                       | Cron schedule for the feed-proxy nginx-reload heartbeat; a safety net against a missed reload during sync.                                                                                                                                                                                                                                                                                                                                                                           | Optional. Commented `*/15 * * * *`                         |
| `TRANSITOUS_AUTO_BUMP_CRON`                                                               | Opt-in cron that advances the pinned Transitous catalog to upstream's latest behind the staging-slot canary; activates the new pin (and promotes) only if the candidate builds and passes the functional probes, otherwise keeps the current pin and alerts. **Unset/empty = disabled** (the pin stays frozen). See [Transit engines](../guides/transit-engines.md).                                                                                                                 | Optional. Default disabled                                 |
| `TRANSITOUS_RUNNER_URL`                                                                   | Base URL of the private Transitous runner; the unprivileged container that executes the upstream catalog scripts. Compose wires this automatically; override it only if you run the runner elsewhere. Unset or empty values in the managed `.env` select the bundled runner through Compose interpolation. An actually empty runtime value outside that interpolation refuses script dispatch; it is not a managed opt-out. Disabling scheduled sync does not block manual dispatch. | Optional. Default `http://openmapx-transitous-runner:4400` |
| `TRANSITOUS_ALERT_GH_TOKEN` / `TRANSITOUS_ALERT_GH_REPO`                                  | When both are set, sync/auto-bump failures and stale feeds open deduped GitHub issues instead of being log-only. Without them a canary rejection can silently freeze the live dataset for days.                                                                                                                                                                                                                                                                                      | Optional. Default log-only                                 |
| `MOTIS_RENTALS_WARMUP_MS` / `MOTIS_RENTALS_POLL_INTERVAL_MS`                              | How long the rentals canary re-polls MOTIS `/rentals` while it enumerates zero providers (GBFS warm-up after a restart) before failing, and the interval between polls.                                                                                                                                                                                                                                                                                                              | Optional. Default `180000` / `5000`                        |
| `MOTIS_HEALTH_BBOX_MIN_LAT` / `_MIN_LNG` / `_MAX_LAT` / `_MAX_LNG`                        | Bounding box coordinates used by MOTIS health checks to probe local data coverage.                                                                                                                                                                                                                                                                                                                                                                                                   | Optional. Default unset                                    |
| `MOTIS_HEALTH_PLAN_FROM_LAT` / `_FROM_LNG` / `_TO_LAT` / `_TO_LNG`                        | Endpoints for synthetic routing plan canary queries during health verification.                                                                                                                                                                                                                                                                                                                                                                                                      | Optional. Default unset                                    |
| `MOTIS_HEALTH_RENTAL_PROVIDER_IDS` / `_PLAN` / `_GROUPS` / `_PROVIDERS` / `_FORM_FACTORS` | Canaries validating rental provider and vehicle availability in live feeds.                                                                                                                                                                                                                                                                                                                                                                                                          | Optional. Default unset                                    |
| `MOTIS_GBFS_CATALOG_ENABLED`                                                              | Automatically discover and sync feeds from the upstream MobilityData GBFS catalog.                                                                                                                                                                                                                                                                                                                                                                                                   | Optional. Default `false`                                  |
| `MOTIS_GBFS_CATALOG_MAX_ADDITIONS`                                                        | Ceiling on new GBFS feeds added in a single sync run.                                                                                                                                                                                                                                                                                                                                                                                                                                | Default `50`                                               |
| `MOTIS_GBFS_CATALOG_CONCURRENCY`                                                          | Concurrent downloads when fetching GBFS catalog entries.                                                                                                                                                                                                                                                                                                                                                                                                                             | Default `4`                                                |
| `MOTIS_GBFS_CATALOG_TIMEOUT_MS`                                                           | Per-feed probe timeout when testing GBFS discovery endpoints.                                                                                                                                                                                                                                                                                                                                                                                                                        | Default `5000` (5 s)                                       |
| `MOTIS_GBFS_CATALOG_MAX_FAILURE_RATIO`                                                    | Maximum tolerated fraction of failed GBFS feeds before catalog update aborts.                                                                                                                                                                                                                                                                                                                                                                                                        | Default `0.35` (35%)                                       |

### MOTIS scope and capacity

For the default `regional-assisted` profile, set `TRANSITOUS_COUNTRIES` or
`MOTIS_FEED_ALLOW_LIST` explicitly. `regional-sovereign` requires origin builds
and matching local OSM. Planet operation is experimental and requires
`MOTIS_OPERATIONS_PROFILE=planet` and `MOTIS_PLANET_CONFIRM=true`.

Set `MOTIS_TWO_SLOT=true` for retained A/B slots; it is recommended for new
installations. `MOTIS_SLOT_MEMORY` controls
the runtime container limit (default `16g` per slot); `MOTIS_SLOT_MEMORY_GB`
(default `16`) reports the capacity envelope to preflight. Keep those values
consistent. `MOTIS_SLOT_CPU`, file-descriptor limits, feed-count caps, retention,
and disk headroom are described in
[MOTIS operations profiles](../administration/motis-operations-profiles.md).
`MOTIS_FREE_DISK_BYTES` overrides the measured free-space value; leave it unset
for real filesystem measurements instead of using it to bypass a shortage.

:::note[Transitous feed-proxy key]
The optional age private key used to decrypt `AGE-ENCRYPTED:` feed values has no
env variable. Drop the file at `infra/docker/secrets/transitous-feed-proxy.age`
on the host and re-render compose; the mount is omitted automatically when the
file is absent. See `infra/docker/secrets/README.md` for the generation steps.
:::

## Advanced & optional

Lower-level toggles, retention, and legal-page metadata. All optional.

| Variable                                                | Description                                                                                                                                                                                         | Required / Default                                                                                |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `LOG_LEVEL`                                             | Fastify log level (`trace`, `debug`, `info`, `warn`, `error`, `fatal`).                                                                                                                             | Optional. Commented `info`                                                                        |
| `RETENTION_SERVER_LOG_DAYS`                             | Days persisted API warning/error logs are kept and disclosed on `/privacy`, 1 to 3650. Container logs remain an infrastructure setting.                                                             | Optional. Default `30`                                                                            |
| `RETENTION_PRIVACY_CASE_DAYS`                           | Days closed data-subject request cases are kept, 30 to 3650.                                                                                                                                        | Optional. Default `1095`                                                                          |
| `RETENTION_AUDIT_LOG_DAYS`                              | Days to keep admin audit-log entries before the daily prune, 1 to 36500.                                                                                                                            | Optional. Commented `365`                                                                         |
| `RETENTION_ADMIN_JOB_DAYS`                              | Days to keep finished admin jobs, 1 to 36500. In-flight jobs are never pruned. Finished data-manager jobs are kept a fixed 90 days.                                                                 | Optional. Commented `30`                                                                          |
| `RETENTION_BACKUP_DAYS`                                 | Days to keep local backups and off-host copies, 1 to 36500. Expired backups are pruned and refused by restore. Only the environment or the platform configuration sets it.                          | Optional. Default `30`                                                                            |
| `BACKUP_RECIPIENTS`                                     | Up to 8 comma-separated age public keys, all `age1pq1…` or all `age1…`, that backup downloads, exports and off-host copies are encrypted to; empty: unencrypted. In the platform configuration too. | Optional. Default empty                                                                           |
| `BACKUPS_SCHEDULE_ENABLED`                              | `false` (or `0`) turns off the daily instance backup. Also the `backups.scheduleEnabled` administration setting; env always wins.                                                                   | Optional. Default `true`                                                                          |
| `BACKUPS_SCHEDULE_TIME`                                 | Start of the daily backup as `HH:MM` in UTC. Unset or blank: the `backups.scheduleTime` setting decides; its blank default picks a time between 04:00 and 04:59 UTC fixed per instance.             | Optional. Default blank                                                                           |
| `BACKUPS_KEEP_LOCAL`                                    | Scheduled backups kept in the local store, 1 to 1000; older ones are deleted. `RETENTION_BACKUP_DAYS` still applies. Also the `backups.keepLocal` setting.                                          | Optional. Default `3`                                                                             |
| `BACKUPS_KEEP_OFF_HOST`                                 | Daily backups kept on the off-host target, 1 to 1000; older copies there are deleted. `RETENTION_BACKUP_DAYS` still applies. Also the `backups.keepOffHost` setting.                                | Optional. Default `14`                                                                            |
| `BACKUPS_VERIFY_WEEKLY`                                 | `false` (or `0`) turns off the weekly restore test of the newest instance backup, which loads its database into a throwaway container. Also the `backups.verifyWeekly` setting.                     | Optional. Default `true`                                                                          |
| `OPERATIONS_NOTIFY_SEVERITY`                            | Lowest severity to notify: `warning`, `critical` or `off`. Also the `operations.notifySeverity` setting; env always wins. See [Notifications](../administration/monitoring.md#notifications).       | Optional. Default `warning`                                                                       |
| `OPERATIONS_NOTIFY_EMAIL`                               | Email operational alerts to active administrators. Also the `operations.notifyEmail` setting; env always wins.                                                                                      | Optional. Default `true`                                                                          |
| `OPERATIONS_NOTIFY_WEBHOOK_URL`                         | Webhook URL, at most 2048 characters; empty: none. Each notification batch is POSTed only here, with item keys, severities and titles. Secret, like `operations.notifyWebhookUrl`; env wins.        | Optional. Default blank                                                                           |
| `OPERATIONS_WATCHDOG`                                   | Restart persistently unhealthy services within the watchdog's limits; `false` turns it off. Also the `operations.watchdog` setting; env always wins.                                                | Optional. Default `true`                                                                          |
| `GITHUB_TOKEN`                                          | GitHub API token for catalog requests. Access and rate limits depend on the token and GitHub policy.                                                                                                | Optional. Commented                                                                               |
| `EXTENSION_CATALOG_URL`                                 | Replaces the default catalog of the **Extensions** store in both source modes, with no fallback. Entries of the catalogue at this address are shown as verified when they are hash-pinned.          | Optional. Unset: the address the setting `extensions.catalogSource` chooses                       |
| `EXTENSION_REVOCATION_URL`                              | Deny-only revocation feed. After a change, the earlier feed's denials apply until the first good read. See [Revocations](../administration/community-extensions.md#publishing-a-revocation).        | Optional. `https://raw.githubusercontent.com/openmapx/community-extensions/main/revocations.json` |
| `OFFLINE_PACKAGE_WORKERS`                               | Concurrent worker jobs for offline map package preparation.                                                                                                                                         | Default `1`                                                                                       |
| `OFFLINE_PACKAGE_MAX_BYTES`                             | Maximum byte size for a single offline package archive.                                                                                                                                             | Default `2000000000` (2 GB)                                                                       |
| `OFFLINE_PACKAGE_MAX_COUNT`                             | Maximum number of offline packages a single user may hold simultaneously.                                                                                                                           | Default `32`                                                                                      |
| `OFFLINE_PACKAGE_MAX_TOTAL_BYTES`                       | Maximum cumulative storage for all offline packages owned by one user.                                                                                                                              | Default `20000000000` (20 GB)                                                                     |
| `OFFLINE_PACKAGE_MIN_FREE_BYTES`                        | Minimum host disk free space required to accept a new offline package build job.                                                                                                                    | Default `1000000000` (1 GB)                                                                       |
| `RATE_LIMIT_OFFLINE_PACKAGE_MAX_BYTES`                  | Rolling archive bytes admitted per trusted network identity by each API process.                                                                                                                    | Default `4000000000` per 600000 ms                                                                |
| `RATE_LIMIT_OFFLINE_PACKAGE_WINDOW_MS`                  | Refill window for the API archive byte allowance and bounded retry metadata.                                                                                                                        | Default `600000`                                                                                  |
| `RATE_LIMIT_OFFLINE_PACKAGE_MAX_CONCURRENT_PER_NETWORK` | Active archive streams admitted per trusted network identity by each API process.                                                                                                                   | Default `4`                                                                                       |
| `RATE_LIMIT_OFFLINE_PACKAGE_MAX_CONCURRENT_GLOBAL`      | Active archive streams admitted across each API process.                                                                                                                                            | Default `16`                                                                                      |
| `OFFLINE_PACKAGE_DELIVERY_MAX_BYTES`                    | Rolling archive bytes admitted by each data-manager process as an independent backstop.                                                                                                             | Default `32000000000` per 600000 ms                                                               |
| `OFFLINE_PACKAGE_DELIVERY_WINDOW_MS`                    | Refill window for the data-manager archive byte allowance and bounded retry metadata.                                                                                                               | Default `600000`                                                                                  |
| `OFFLINE_PACKAGE_DELIVERY_MAX_CONCURRENT`               | Active archive streams admitted by each data-manager process.                                                                                                                                       | Default `16`                                                                                      |
| `LEGAL_CONTROLLER_NAME`                                 | Operator legal name shown on `/imprint`, `/terms` and `/privacy`.                                                                                                                                   | Optional. Commented                                                                               |
| `LEGAL_CONTROLLER_STREET`                               | Operator street address.                                                                                                                                                                            | Optional. Commented                                                                               |
| `LEGAL_CONTROLLER_POSTAL_CODE`                          | Operator postal code.                                                                                                                                                                               | Optional. Commented                                                                               |
| `LEGAL_CONTROLLER_CITY`                                 | Operator city.                                                                                                                                                                                      | Optional. Commented                                                                               |
| `LEGAL_CONTROLLER_COUNTRY`                              | Operator country.                                                                                                                                                                                   | Optional. Commented                                                                               |
| `LEGAL_CONTROLLER_EMAIL`                                | Legal contact email.                                                                                                                                                                                | Optional. Commented                                                                               |
| `LEGAL_CONTROLLER_PHONE`                                | Legal contact phone.                                                                                                                                                                                | Optional. Commented                                                                               |
| `LEGAL_DATA_REQUEST_EMAIL`                              | Mailbox for data-subject requests; the legal contact email when unset.                                                                                                                              | Optional. Commented                                                                               |
| `LEGAL_DEPLOYMENT_JURISDICTION`                         | ISO 3166-1 alpha-2 jurisdiction, optionally with a subdivision, e.g. `DE-BE`.                                                                                                                       | Optional. Commented                                                                               |
| `LEGAL_PRIVACY_SOURCES`                                 | Strict JSON source declarations used by the access report.                                                                                                                                          | Optional. Commented `[]`                                                                          |
| `LEGAL_SUPERVISORY_AUTHORITY_NAME`                      | Data-protection supervisory authority (name + address) named on `/privacy`. Leave blank to omit the sentence.                                                                                       | Optional. Commented                                                                               |
| `LEGAL_SUPERVISORY_AUTHORITY_URL`                       | URL of the supervisory authority above.                                                                                                                                                             | Optional. Commented                                                                               |
| `LEGAL_HOSTING_PROVIDER`                                | Hosting provider (name + address) disclosed on `/privacy`. Leave blank to omit.                                                                                                                     | Optional. Commented                                                                               |
| `LEGAL_HOSTING_LOCATIONS`                               | Human-readable hosting locations shown on `/privacy`, e.g. `Germany and Finland (EU)`.                                                                                                              | Optional. Commented                                                                               |

Offline-package delivery counters are in-memory and apply independently to the API and the
data-manager process. They protect process resources and start over when a process restarts;
enforce deployment-wide concurrency and egress limits at the edge or CDN.

:::tip[Legal pages]
The legal fields are optional but required for complete production
`/imprint`, `/terms` and `/privacy` pages. Leave them blank to omit the
corresponding rows. The API serves them to the legal pages; when the API cannot
be reached, those pages show an error instead of the facts.
:::

### Extension store settings

Three settings under **Admin → Settings** (group **Extensions**) decide what the
store reads and what a revocation does. They are stored in the database and have
no environment variable. [Community extensions](../administration/community-extensions.md)
describes each.

| Setting                      | Default  | Meaning                                                                                                                                            |
| ---------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `extensions.catalogSource`   | `latest` | `latest` reads the default catalog from the catalog repository's `main` branch, `pinned` at the commit this release records.                       |
| `extensions.revocationCheck` | `true`   | Read the revocation feed once a day. `false` makes no scheduled request; the feed is still read when you preview, install or update an extension.  |
| `extensions.remoteDisable`   | `true`   | Disable an installed extension when the revocation feed marks its version as critical. `false` only reports it. Nothing is uninstalled or deleted. |

### Settings and their variables

Every value the administration's settings pages store is a setting with a
dotted key, such as `email.fromAddress` or `retention.auditLogDays`. A setting
the environment may set takes the variable derived from its key: the segments
joined with `_`, each camelCase word split, upper-cased. So `email.fromAddress`
is `EMAIL_FROM_ADDRESS` and `legal.controller.name` is `LEGAL_CONTROLLER_NAME`.
A set variable wins over the stored value, which wins over the default. An empty
variable counts as unset. Booleans accept exactly `true`, `false`, `1` or `0`.
The API refuses to start, naming the variables, when one holds a value its
setting does not accept. A stored value the setting does not accept, such as a
row edited by hand, does not stop the API: it logs the setting at start, the
features that read it refuse it, and the settings editor marks it until you save
a valid value.

## Data-use policy

Each data source declares whether it may be used commercially. By default the
default permits all source classes. Commercial operators should review and
exclude sources whose terms do not permit their use. These are resolved
env-first, then the admin toggle at `/admin/settings/data-use`, then the default; set them
only if you need to restrict. See
[Data-use policy](../administration/integrations-administration.md#data-use-policy)
for what each class covers.

| Variable                        | Description                                                                                                                        | Required / Default       |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| `DATA_USE_ALLOW_NON_COMMERCIAL` | Set to `false`/`0` to exclude sources whose licence forbids commercial use (`commercialUse: "no"`). Overrides the admin toggle.    | Optional. Default `true` |
| `DATA_USE_ALLOW_GREY_AREA`      | Set to `false`/`0` to exclude sources with unclear or undocumented terms (`commercialUse: "unknown"`). Overrides the admin toggle. | Optional. Default `true` |

## Overture Maps POIs

Schedules and switches for the regional Overture Maps Places refresh.

| Variable                             | Description                                                                                                                                                                                                                                                                                                                  | Required / Default                                        |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `OVERTURE_ENABLED`                   | Set to `true` to discover and atomically import newer Overture Places releases for `OPENMAPX_REGION`.                                                                                                                                                                                                                        | Optional. Default unset                                   |
| `OVERTURE_SYNC_CRON`                 | Cron schedule for checking and refreshing the regional snapshot.                                                                                                                                                                                                                                                             | Optional. Default `0 5 * * 2` (weekly, Tuesday 05:00 UTC) |
| `OVERTURE_CONFLATION_RETRY_CRON`     | Retry an incomplete OSM↔Overture link rebuild without downloading or importing Places again. Recovery also runs once at startup.                                                                                                                                                                                             | Optional. Default `*/15 * * * *`                          |
| `OVERTURE_RELEASE_RETENTION`         | Number of completed local release snapshots to retain, including the active release. Applied only after fused quality validation and link publication. Overture deletes public releases after about 60 days, so retained local snapshots become the only copy afterwards and higher values keep data Overture has withdrawn. | Optional. Default `2`; range 1 to 12                      |
| `OVERTURE_DISK_RESERVE_BYTES`        | Free-space safety reserve kept beyond estimated pull/ingest working space.                                                                                                                                                                                                                                                   | Optional. Default `5368709120` (5 GiB)                    |
| `OVERTURE_FIRST_PULL_ESTIMATE_BYTES` | Working-space estimate for the first regional pull when no earlier snapshot exists. Later pulls use prior local snapshot sizes.                                                                                                                                                                                              | Optional. Default `2147483648` (2 GiB)                    |
| `OVERTURE_INGEST_BYTES_PER_ROW`      | PostGIS staging admission allowance per contracted Overture row (minimum 4 GiB or 1.5× the active schema size).                                                                                                                                                                                                              | Optional. Default `4096` (4 KiB)                          |

The job uses Overture's official STAC catalog, skips an installed release,
resolves exact spatially relevant Places assets, validates a local release
contract, pulls only the configured region, and swaps a fully validated staging
schema into service. OSM↔GERS link rebuilding has a separate durable state and
retry schedule with resumable extraction, scoring, assignment, and publication
phases: a missing PBF or failed rebuild does not roll back a valid Places
release. See [Overture Places](../features/overture-places.md).

After the first successful ingest, enable `poi-overture` in **Admin →
Integrations** to return Overture search results and `knowledge-overture` to
enrich matched OSM place cards. `OVERTURE_ENABLED` maintains the data but does
not silently enable either runtime integration.

## Notable places for search

The data-manager keeps an index of places that many Wikipedias cover, fetched
from Wikidata, so search can tell the Louvre in Paris from a bar called Louvre
nearby without a self-hosted geocoder. About 1,000 cities known worldwide (100
or more language editions) are indexed too, so a city is found by its name in
other languages: "rom" finds Rome. Things Wikidata gives a coordinate but that
are no place to go to (events, languages, historical states, sports clubs,
craters on the Moon) are left out. It builds the index once when none is
published and refreshes it on a schedule; a failed refresh keeps the previous
snapshot, and a busy endpoint is retried for a few minutes first.
**Admin → Data → Search & places → Notable places** shows the snapshot and rebuilds it
on demand.

| Variable                       | Description                                                                                                         | Required / Default                                            |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `NOTABLE_PLACES_REFRESH_CRON`  | Cron schedule for the refresh. `off` disables both the refresh and the first build, and no request leaves the host. | Optional. Default `0 2 1 * *` (monthly, 1st, 02:00 UTC)       |
| `NOTABLE_PLACES_SPARQL_URL`    | Wikidata SPARQL endpoint that supports QLever's per-language label predicates.                                      | Optional. Default `https://qlever.dev/api/wikidata`           |
| `NOTABLE_PLACES_MIN_SITELINKS` | Wikipedia language editions a place needs to be indexed. Smaller settlements are left out; geocoders rank them.     | Optional. Default `8`; resulting size varies with source data |

## Natural-language search

[Natural-language search](../features/natural-language-search.md) (the
`search-nlp` integration) is normally configured at `/admin/integrations`.
It is **cloud-off by default**: the provider list contains local Ollama followed
by keyword parsing. A cloud model is used only when it is listed, its credential
exists, and the active privacy policy authorizes cloud. If you would rather pin
the configuration from the environment, use the per-integration form below
(`INTEGRATION_SEARCH_NLP_<KEY>`). `PROVIDERS` must contain a JSON array.

| Variable                                            | Description                                                                                                                     | Required / Default         |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| `INTEGRATION_SEARCH_NLP_PROVIDERS`                  | Ordered JSON definitions for `keyword`, `ollama`, `anthropic`, `openai`, `google`, `openrouter`, or `openai-compatible`.        | Local Ollama, then keyword |
| `INTEGRATION_SEARCH_NLP_PRIVACY_MODE`               | `strict` disables cloud server-side; `consent` requires explicit user consent; `open` permits server-policy-deferred cloud use. | `consent`                  |
| `INTEGRATION_SEARCH_NLP_ROUND_COORDS_DECIMALS`      | Decimal places retained for the map center sent to a model and used in cache partitioning.                                      | `2`; range 0 to 5          |
| `INTEGRATION_SEARCH_NLP_INTENT_CACHE_TTL_SECONDS`   | Parsed-intent cache lifetime in seconds.                                                                                        | `86400`                    |
| `INTEGRATION_SEARCH_NLP_RATE_LIMIT_PER_IP_PER_HOUR` | Fixed-window parse limit per client IP.                                                                                         | `200`                      |
| `INTEGRATION_SEARCH_NLP_ANTHROPIC_API_KEY`          | Credential for `anthropic` definitions.                                                                                         | Optional; unset            |
| `INTEGRATION_SEARCH_NLP_OPENAI_API_KEY`             | Credential for `openai` definitions.                                                                                            | Optional; unset            |
| `INTEGRATION_SEARCH_NLP_GOOGLE_API_KEY`             | Credential for `google` (Gemini) definitions.                                                                                   | Optional; unset            |
| `INTEGRATION_SEARCH_NLP_OPENROUTER_API_KEY`         | Credential for `openrouter` definitions.                                                                                        | Optional; unset            |
| `INTEGRATION_SEARCH_NLP_COMPATIBLE_API_KEY`         | Dedicated credential for custom compatible endpoint definitions.                                                                | Optional; unset            |

For example, this pins a Gemini-first chain from `.env`:

```bash
INTEGRATION_SEARCH_NLP_PROVIDERS='[{"id":"gemini","type":"google","model":"gemini-2.5-flash"},{"id":"local","type":"ollama","model":"gemma3:4b-it-qat"},{"id":"keyword","type":"keyword"}]'
INTEGRATION_SEARCH_NLP_PRIVACY_MODE=consent
INTEGRATION_SEARCH_NLP_GOOGLE_API_KEY=replace-with-vault-or-environment-secret
```

Environment values override admin-stored values. Prefer the Credentials tab for
secrets when you do not need an immutable deployment-level override. See the
[provider reference](../features/natural-language-search.md#provider-architecture)
for every definition field, OpenRouter privacy controls, and custom endpoint
requirements.

To run the local model, enable the **`local-ai`** backend service (Ollama). Its
container tuning uses `LOCAL_AI_MEMORY` (default
`8g`), `OLLAMA_KEEP_ALIVE` (default `30m`), `OLLAMA_MAX_LOADED_MODELS` (default
`1`).

## Per-integration and per-service overrides

Manage integration credentials and service settings in the admin UI. Set an
environment override only when you want to pin it at deployment level:

- `/admin/integrations`: per-integration detail pages.
- `/admin/integrations/bulk`: every integration on one page, plus a generated
  catalogue (Copy config / Copy credentials / Copy all) you can paste into
  `.env`.
- `/admin/system/services/<id>`: per-service config, exposed as
  `SERVICE_<ID>_<KEY>` (for example `SERVICE_VALHALLA_BUILD_ELEVATION=false`).

Nothing in these override blocks is required at deploy time. Paste only the
lines you want to pin from the bulk page; the admin UI generates them on demand
so the catalogue stays in sync with the live manifests.

## Where to go next

- **[How it works](../overview/how-it-works.md)** — the service/integration model
  these variables wire together.
- **[Requirements](./requirements.md)** — host prerequisites and hardware sizing
  for the engines you enable.
- **[Getting started](./getting-started.md)**, **[Preparing data](./preparing-data.md)**,
  and **[Managing services](./managing-services.md)** — the step-by-step
  deployment, data-build, and lifecycle walkthroughs.

### Changing release selection

`stable` is the default and fails, without falling back to a faster channel, while no stable release has been published. `preview` follows named prereleases. An instance that tracks `main` sets `OPENMAPX_RELEASE=main` in `infra/docker/.env`. Changing configuration does not silently replace the applied release pins: inspect `openmapx compose release --status`, then use System → Updates or authenticated `update apply` after `compose release --check`. Bare selection is for bootstrap or exact-match recovery; clearing refuses while the running Data Manager uses the pinned image.

### Generating configuration from the admin panel

Saving settings and generating a configuration are separate from replacing
containers. **Generate configuration** in **System → Deployment → Compose and host recovery** checks the preview
revision, commits the current desired settings and prepares hardlinks without
starting services. Use the guarded service Apply/Update or protected **System → Deployment** or **System → Updates**
workflow when container replacement is required. Host environment overrides retain
their ownership and cannot be overwritten through this generation action.

### OSM query engines

See [Self-hosting OSM queries](../guides/osm-data-queries.md) for engine
setup, migration and diagnosis. Configure regol in the service catalog or
use `SERVICE_REGOL_SERVER_<KEY>` in `infra/docker/.env`, for example
`SERVICE_REGOL_SERVER_REGOL_SOURCE_POLL_SECONDS=600`. Recreate the service to
apply changes. The default query timeout cap is 180 seconds, the queue wait
is 15 seconds and the slot count follows available CPUs. The image listens
on port 8080. `REGOL_SERVER_HOST_PORT` changes the loopback port from 8084.

`OSM_QUERY_PRIMARY_ENGINE` selects `auto` (default), `overpass` or `regol-server`.
Auto tries regol-server, then Overpass, then community providers by ID.
Choosing a disabled engine behaves like `auto`. The setting is also available
as `osmQuery.primaryEngine` in the map settings.

`OSM_QUERY_ALLOW_PUBLIC_OVERPASS` controls **Allow public Overpass API**
(`osmQuery.allowPublicOverpass`) under **Settings → Map → OSM queries**.
It defaults to `true`. A value set through the environment overrides the admin
setting.

- With local engines enabled, OpenMapX tries them in order. When none can
  answer, eligible queries may send map areas and search terms to
  overpass-api.de and then overpass.kumi.systems.
- Without a local engine, OpenMapX uses `OVERPASS_URL` if set. Otherwise it
  uses overpass-api.de and can retry at overpass.kumi.systems. The API
  container normally sets `OVERPASS_URL` to `https://overpass-api.de`, so
  this path uses just that host.
- With the switch off, the API's Overpass client skips both public hosts,
  including either hostname in `OVERPASS_URL`. Overpass health checks skip
  them too. With no local engine, the client can still use an operator URL
  at another host. Without one, queries are unavailable. Harbour facilities
  always require a local engine.

The API loads these settings at startup and reloads them after a save or
import. If a read fails, the client disables public queries until a successful
reload. Check the API logs and correct the settings if needed.

The client and Overpass health checks never follow redirects. Use network
controls for wider outbound restrictions. [OpenConditions ingest workers](../guides/osm-data-queries.md#openconditions)
use the URLs from their last deployment. Apply changes to those workers after
changing the switch or engine selection.
