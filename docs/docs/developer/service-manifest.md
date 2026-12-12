---
title: Service manifest
description: "The service.json schema for authoring an OpenMapX backend service: every field, grounded in the validator."
sidebar_position: 4
---

# Service manifest reference

A `service.json` declares a backend container's image, ports, mounts,
capabilities, data requirements and operator settings. The Compose renderer
combines validated manifests with enabled-service selection, resolved
configuration and deployment settings to produce the stack.

Use this reference when adding or changing a service. For the service and
integration model, see [How it works](../overview/how-it-works.md). For enabling,
rendering and running a service, see [Managing services](../install/managing-services.md).
External authors should also follow [Building an external extension](./building-an-external-extension.md).

## Where it lives

A service named `valhalla` lives at `services/valhalla/service.json`. The
directory slug must equal the manifest's `id`, and first-party bind-mount
sources resolve relative to that directory. Community services install in the
operations agent's community store,
`infra/docker/state/ops-agent/community/<repo-hash>/`, at most four directory levels into their
repository, and cannot declare bind mounts.

A production instance has no checkout. The ops-agent, the fixed CLI it runs and
the host's `openmapx` launcher all run the CLI of a release's ops-agent image,
whose runtime bundle embeds every `services/<id>/service.json` and the files
the manifests mount from their service directories when it is built. A release
therefore pins the manifests and service files together with the agent image;
render copies the files into the instance's service-file store (see
[Changing a service's files](../install/managing-services.md#service-file-overrides)).
Run from source (`pnpm openmapx` in a development checkout, tsx and tests), the
code reads the manifests and files of the checkout it runs from.
Adding a built-in service means adding its directory, its ID to
`RELEASE_BUILT_IN_SERVICE_IDS` and its manifest URL to
`packages/core/src/services/embedded-built-in-services.bundle.ts`; a test fails
until all three agree. Built-in integration manifests (`integrations/<id>/manifest.json`)
are embedded the same way, for their configuration schemas.

A first-party service is named after the component it runs: its ID equals its
directory, its image name (`ghcr.io/openmapx/<id>`) and, for a service the
release pins, its key in the release manifest. The API is `api`, the web app
`web`. Code that names one of the platform's own services, or decides
something because of which one it is, uses `CORE_SERVICE_ID` and the lists in
`packages/core/src/services/core-service-ids.ts` rather than a string literal.
A community service may not use the ID of a built-in service: the community
manifest rules refuse it when a repository is inspected, installed or read, and
the renderer refuses it again. The renderer also refuses a community service
that has no extension record, because only the record names the extension
whose label its volumes and networks carry.

Community services are trusted by digest: the agent records the SHA-256 of
every manifest it validated when it installed a repository, and the agent and
its fixed CLI load only recorded manifests whose bytes still match
([community extensions](../administration/community-extensions.md#what-happens-on-install)).

The portable Zod schema and semantic validator live in
`packages/extension-contracts/src/service.ts`, with provenance restrictions in
`service-policy.ts`. Core re-exports them through
`packages/core/src/services/manifest-schema.ts`. A file that fails validation is
dropped from the registry with an error; it never reaches the renderer. You can
validate and inspect a manifest from the CLI:

```bash
openmapx services list          # every manifest that validated
openmapx services get valhalla  # the full parsed manifest
```

## A complete example

This excerpt uses the image pin and main settings from
`services/valhalla/service.json`. It shows the manifest shape; the shipped file
also contains traffic-watchdog wiring and a personal-data declaration. Consult
the shipped manifest when reproducing the complete service:

```json
{
  "id": "valhalla",
  "name": "Valhalla",
  "version": "1.0.0",
  "description": "Multi-modal routing engine using OpenStreetMap data.",
  "license": "MIT",
  "quality": "built-in",
  "homepage": "https://valhalla.github.io/valhalla/",
  "documentation": "https://valhalla.github.io/valhalla/api/",

  "container": {
    "image": "ghcr.io/valhalla/valhalla-scripted",
    "tag": "3.9.1",
    "digest": "sha256:6238809f9dc3057743d70a20efd3911ec38e458bfa13a0601909b58f68dfd956",
    "expose": [8002],
    "environment": {
      "SERVE_TILES": "True",
      "BUILD_ELEVATION": "True"
    },
    "memory": "16g",
    "restart": "unless-stopped",
    "healthcheck": {
      "type": "http",
      "path": "/status",
      "port": 8002,
      "interval": "30s",
      "timeout": "10s",
      "retries": 5
    }
  },

  "provides": ["routing-engine"],
  "consumes": [{ "type": "osm-pbf", "mountAt": "/custom_files", "required": true }],

  "bindMounts": [
    { "source": "config/valhalla.json", "target": "/custom_files/valhalla.json", "readOnly": false }
  ],

  "configSchema": {
    "type": "object",
    "properties": {
      "BUILD_ELEVATION": { "type": "boolean", "default": true, "title": "Build elevation data" },
      "BUILD_ADMINS": { "type": "boolean", "default": true, "title": "Build admin boundaries" }
    }
  },

  "exposure": {
    "hostPorts": [{ "container": 8002, "host": 8002, "bindAddress": "127.0.0.1" }]
  },

  "ui": { "category": "routing", "icon": "icons/valhalla.svg" }
}
```

Only `id`, `name`, `version`, `quality`, and `container` (with `image` + `tag`)
are required. Other fields are optional in the portable schema. Host installation adds
community admission rules, including a mandatory container digest and a
configuration schema accepted by the trusted renderer.

## Identity

The top-level descriptive fields.

| Field             | Type    | Required  | Notes                                                                                                                                                                                                                                         |
| :---------------- | :------ | :-------: | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`              | string  |    yes    | Must match `^[a-z0-9]+(-[a-z0-9]+)*$`, at most 48 characters, so `openmapx-<id>` fits one DNS label. Becomes the compose service name and must equal the directory slug.                                                                      |
| `name`            | string  |    yes    | Human-readable label shown in the admin UI.                                                                                                                                                                                                   |
| `version`         | string  |    yes    | A [semantic version](https://semver.org/) such as `1.0.0` for a community service; any non-empty string for a built-in one.                                                                                                                   |
| `description`     | string  |    no     | Short tagline surfaced in the catalog and admin detail page.                                                                                                                                                                                  |
| `author`          | string  |    no     | Free-form attribution.                                                                                                                                                                                                                        |
| `license`         | string  |    no     | SPDX identifier by convention (`MIT`, `Apache-2.0`).                                                                                                                                                                                          |
| `homepage`        | URL     |    no     | Project homepage; validated as a URL.                                                                                                                                                                                                         |
| `documentation`   | URL     |    no     | API/docs URL; validated as a URL.                                                                                                                                                                                                             |
| `quality`         | enum    |    yes    | `built-in` or `community`. Display label only; the sandbox uses where the manifest was loaded from (see [Quality tiers](#quality-tiers)).                                                                                                     |
| `platform`        | string  | community | The `major.minor` extension protocol the service is written for, such as `"1.0"`. Required for a community service, which the host refuses when it does not support that protocol; optional for a built-in one.                               |
| `privateNetworks` | name[]  |    no     | Audited first-party capability only. Names reviewed private networks (`openmapx-private-<name>`) the service joins, so a multi-container bundle can keep its traffic off `openmapx`. See [Private bundle networks](#private-bundle-networks). |
| `platformNetwork` | boolean |    no     | Audited first-party capability only. `false` keeps the service off `openmapx`; it then needs at least one `privateNetworks` entry. Defaults to joining `openmapx`.                                                                            |

A community service's `id`, like its database roles and schemas, belongs to
the extension that first installed it. Another extension that declares the same
id is refused before anything changes, also after the first one was
uninstalled with its data kept.

## `container`

The image and its runtime knobs. Most fields map one-to-one onto docker-compose
service keys; the renderer copies them through.

The renderer writes `pull_policy: never` for every service, so Compose never
pulls an image itself. The CLI and the operations agent make each image present
before they start a container, through one pull path: built-in images with the
host's registry credentials, community images without any. An installed
community service's image must therefore be publicly pullable.

| Field             | Type                   | Notes                                                                                                                                                                                                                                                                                                                                                                                       |
| :---------------- | :--------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `image`           | string                 | **Required.** Lowercase, no tag suffix: matches `^[a-z0-9]([a-z0-9._\-/])*$`. Put the version in `tag`.                                                                                                                                                                                                                                                                                     |
| `tag`             | string                 | **Required.** The image tag (`latest`, `2.10.2`, `v3.6`); matches `^[a-zA-Z0-9._-]+$`.                                                                                                                                                                                                                                                                                                      |
| `digest`          | string                 | OCI manifest pin, `sha256:` followed by 64 lowercase hex digits. Optional in the portable schema; mandatory for installed community services. When present, the renderer uses `image:tag@digest`; `tag` remains required metadata.                                                                                                                                                          |
| `expose`          | number[]               | Container ports exposed to the service's attached Compose network. Required if `exposure.proxy.enabled` is `true`.                                                                                                                                                                                                                                                                          |
| `networkAliases`  | string[]               | Extra DNS aliases on the service's home network (`openmapx` for built-ins, its isolated network for community services), next to the `openmapx-<service-id>` name every service gets (see [Network names](#network-names)). Each must be a valid DNS label, may not start with `openmapx-` and may not collide with another service id or alias. Aliasing the service's own id is harmless. |
| `command`         | string \| string[]     | Container command. First-party services may use Compose interpolation; community services render `$` literally.                                                                                                                                                                                                                                                                             |
| `entrypoint`      | string \| string[]     | Container entrypoint. First-party services may use Compose interpolation; community services render `$` literally.                                                                                                                                                                                                                                                                          |
| `environment`     | object (string→string) | Environment variables. First-party services support `${VAR}`, `${VAR:-default}`, and `${VAR:?error message}` interpolation passed to Docker Compose for deployment-time resolution. Community services render `$` literally and should use `configSchema` for operator-supplied settings.                                                                                                   |
| `envFile`         | string[]               | `env_file` pass-through. Relative paths under `infra/docker/` only. First-party services only: it can expose the deployment `.env`. Third-party services should use `configSchema`; secret fields arrive through `/run/secrets/<KEY>` with `<KEY>_FILE`.                                                                                                                                    |
| `workingDir`      | string                 | Working directory inside the container.                                                                                                                                                                                                                                                                                                                                                     |
| `user`            | string                 | Run-as user, e.g. `"${UID:?…}:${GID:?…}"` for the deployment's user, which a host render writes into `.env`.                                                                                                                                                                                                                                                                                |
| `shmSize`         | string                 | Shared-memory size, e.g. `"1g"`.                                                                                                                                                                                                                                                                                                                                                            |
| `memory`          | string                 | Memory limit, e.g. `"16g"`, `"512m"`. **Required for third-party services**, as a literal size of at least `6m` with a `k`, `m` or `g` unit (Docker refuses less): a Compose reference such as `${MEMORY:-512m}` is rejected, because community values are never interpolated.                                                                                                              |
| `restart`         | enum                   | `no`, `on-failure`, `always`, or `unless-stopped`.                                                                                                                                                                                                                                                                                                                                          |
| `stopGracePeriod` | string                 | How long Docker waits for the container to stop before killing it (`stop_grace_period`), as a duration such as `30s`, `5m` or `1m30s`. Docker's default is 10 seconds; a service that must flush state on shutdown (a database writing its buffers at its shutdown checkpoint) needs longer, or every restart is a crash it recovers from.                                                  |
| `capAdd`          | string[]               | Linux capabilities to add, from a fixed allowlist; unknown strings are rejected. For a third-party service each entry is a grant `capability:<NAME>` the administrator approves at install; escape-class caps (`SYS_ADMIN`, `SYS_PTRACE`, `SYS_TIME`, `SYS_CHROOT`, `NET_ADMIN`, `MKNOD`, `DAC_READ_SEARCH`, `IPC_LOCK`, `AUDIT_WRITE`, …) are host-risk grants. `"ALL"` is refused.        |
| `capDrop`         | string[]               | Capabilities to drop. Accepts allowlisted names plus the special `"ALL"`. Honoured for built-in services only: a third-party service always drops `ALL` and gets back only its `capAdd` grants.                                                                                                                                                                                             |
| `devices`         | string[]               | Host devices to pass through. Each entry is a normalized `/dev/<path>` of letters, digits, `_`, `-` and `/`, at most 255 characters, without `//` or a trailing `/` (`/dev//sda` is refused). For a third-party service each entry is a grant `device:<path>`.                                                                                                                              |
| `gpu`             | object                 | Device reservation with `driver` (default `nvidia`), `count` (positive integer or `"all"`, default `"all"`) and `capabilities` (default `["gpu"]`). Requires a host and container runtime configured for that device driver. For a third-party service this is the grant `gpu`.                                                                                                             |
| `privileged`      | boolean                | Run privileged. For a third-party service this is the grant `privileged`.                                                                                                                                                                                                                                                                                                                   |
| `networkMode`     | enum                   | `bridge` or `host`. For a third-party service `host` is the grant `host-network`, and cannot be combined with `requests.platformServices`, `requests.reachableByPlatform` or `requests.peerServices`.                                                                                                                                                                                       |
| `dependsOn`       | array                  | Start-order dependencies: `{ "service": "<id>", "condition": "service_started" \| "service_healthy" }`.                                                                                                                                                                                                                                                                                     |
| `logging`         | object                 | Compose logging: `{ "driver": "...", "options": { ... } }`. For a third-party service this is the grant `logging`. Without it the container gets the platform default, the `local` driver with `max-size` `20m` and `max-file` `5`, or none with `OPENMAPX_CONTAINER_LOGGING=daemon`; built-in services leave it unset.                                                                     |
| `healthcheck`     | object                 | See below.                                                                                                                                                                                                                                                                                                                                                                                  |

### Network names

Every service answers to `openmapx-<service-id>` on each network of the stack
it joins: `openmapx-postgis`, `openmapx-data-manager`, `openmapx-api`, and a
community service `weather-feed` as `openmapx-weather-feed`. Internal URLs,
host settings and host allow-lists use only these names, for example
`postgresql://openmapx_api@openmapx-postgis:5432/openmapx` or
`http://openmapx-valhalla:8002`. The renderer gives every service the same
string as its `container_name`, so `docker exec openmapx-postgis …` reaches it;
code derives such targets from `serviceContainerName` in
`packages/core/src/services/core-service-ids.ts`, and a manifest cannot choose
another name. Docker Compose also registers the bare service
ID on every network, but nothing in OpenMapX relies on it: behind an
operator-run reverse proxy (`OPENMAPX_PROXY_NETWORK`), a routed service also
joins the proxy's shared network, and Docker can resolve a bare ID such as
`redis` there to another project's container. The `openmapx-` name is never
attached to that shared network.

The prefix is reserved: validation refuses a service ID or a declared
`networkAliases` entry that starts with `openmapx-`. An
installed community service is refused when its environment, command,
healthcheck or configuration defaults reach a built-in service by its bare ID:
in a URL (`http://overpass:80`), a host setting (`DB_HOST=postgis`) or a
`host:port` value (`redis:6379`). Write `http://openmapx-overpass:80`.

### Network isolation

Bridge-mode built-ins join the shared `openmapx` network and reach each other
there by their `openmapx-<service-id>` names. Each community service instead receives exactly one dedicated
network named `openmapx-community-<normalized-service-id>` and never joins
`openmapx`. Without a grant, community services therefore cannot connect
directly to each other or to Redis, Postgres, the API, data-manager, or other
platform peers. They retain ordinary outbound internet access through their own
bridge.

### Grants and networks

A third-party service asks for everything beyond that sandbox in its manifest.
Each such request is a grant, which the administrator approves when installing
the extension; the renderer refuses a service with a grant its installation did
not approve. A service may ask for at most 64 grants and one installation for
at most 256 over all its services; the review of an extension that asks for
more names the problem ("more grants than an installation can approve") and
cannot be confirmed.

| Manifest field                                | Grant                   | Risk                                                                                                                                                      |
| :-------------------------------------------- | :---------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `requests.hostPaths[]` with `readOnly: true`  | `host-path:<source>:ro` | elevated                                                                                                                                                  |
| `requests.hostPaths[]` with `readOnly: false` | `host-path:<source>:rw` | host                                                                                                                                                      |
| `container.networkMode: "host"`               | `host-network`          | host                                                                                                                                                      |
| `container.devices[]`                         | `device:<path>`         | host                                                                                                                                                      |
| `container.gpu`                               | `gpu`                   | elevated                                                                                                                                                  |
| `container.capAdd[]`                          | `capability:<NAME>`     | elevated for `CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `FSETID`, `KILL`, `NET_BIND_SERVICE`, `NET_RAW`, `SETFCAP`, `SETGID`, `SETPCAP`, `SETUID`; host otherwise |
| `container.privileged: true`                  | `privileged`            | host                                                                                                                                                      |
| `container.logging`                           | `logging`               | elevated                                                                                                                                                  |
| `requests.platformServices[]`                 | `platform-service:<id>` | elevated                                                                                                                                                  |
| `requests.reachableByPlatform: true`          | `reachable-by-platform` | elevated                                                                                                                                                  |
| `requests.peerServices: true`                 | `peer-services`         | elevated                                                                                                                                                  |
| `requests.database.roles[]`                   | `database-role:<name>`  | elevated                                                                                                                                                  |

An approved grant renders as follows:

| Grant                   | Compose output                                                                                                                                                                                                                     |
| :---------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| none                    | the community network, a process limit of 512, `no-new-privileges` and `cap_drop: ["ALL"]`                                                                                                                                         |
| `host-path:<source>:ro` | a bind mount in the long syntax with `read_only: true`                                                                                                                                                                             |
| `host-path:<source>:rw` | a bind mount in the long syntax with `read_only: false`                                                                                                                                                                            |
| `host-network`          | `network_mode: host`, and no network; the container reaches the API from the `openmapx` bridge gateway, which `TRUST_PROXY_RANGES=uniquelocal` trusts, so it counts as a trusted proxy and can set the client address the API sees |
| `device:<path>`         | `devices`                                                                                                                                                                                                                          |
| `gpu`                   | a device reservation under `deploy.resources.reservations`                                                                                                                                                                         |
| `capability:<NAME>`     | the approved name in `cap_add`, with `cap_drop: ["ALL"]` still in effect                                                                                                                                                           |
| `privileged`            | `privileged: true`                                                                                                                                                                                                                 |
| `logging`               | `logging`                                                                                                                                                                                                                          |
| `platform-service:<id>` | the enabled target's `openmapx-ext-<service-id>` network. The `overpass` grant also sets the local query endpoint                                                                                                                  |
| `reachable-by-platform` | the network `openmapx-extensions`                                                                                                                                                                                                  |
| `peer-services`         | the network `openmapx-peers-<extensionId>`                                                                                                                                                                                         |
| `database-role:<name>`  | the Docker secret `<connectionKey>` (default `DATABASE_URL`) and `<connectionKey>_FILE`                                                                                                                                            |

The secret holds `postgresql://<role>:<password>@openmapx-postgis:5432/openmapx`
for the provisioned role; the service reads it from `/run/secrets/<connectionKey>`.
The value never appears in the Compose file or the environment, and an
administrator cannot set or remove it as a credential (`409 MANAGED_BY_PLATFORM`).
A configuration apply refuses to start a service whose role is not provisioned.
A manifest that requests a database role must also list `postgis` in
`requests.platformServices`: the host in the connection string resolves only on
that network, so admission refuses the role without it.

A requested host path is refused when it is, lies inside or contains the
OpenMapX instance directory, as well as the host-authority paths listed under
[Quality tiers](#quality-tiers). Its `target` is a normalized absolute path
without `:`.

The networks:

| Network                        | Members                                                                                       |
| :----------------------------- | :-------------------------------------------------------------------------------------------- |
| `openmapx-community-<id>`      | the community service alone; its declared `networkAliases` live here                          |
| `openmapx-extensions`          | `api` and `data-manager`, always, and each community service granted `reachable-by-platform`  |
| `openmapx-ext-postgis`         | `postgis`, always, and each community service granted `platform-service:postgis`              |
| `openmapx-ext-overpass`        | `overpass` and services granted `platform-service:overpass` when Overpass is selected         |
| `openmapx-ext-regol-server`    | `regol-server` and services granted `platform-service:overpass` when regol-server is selected |
| `openmapx-peers-<extensionId>` | the services of one extension granted `peer-services`                                         |

`postgis` and `overpass` are the only platform services an extension may
request. The built-ins join their extension network whenever they are rendered,
whatever is installed, so installing or removing an extension never recreates
them. On each of these networks a service answers only to
`openmapx-<service-id>`; declared aliases stay on its home network. The
community and peer networks, and every named volume of a community service,
carry the Docker label `org.openmapx.extension=<extensionId>`. Docker takes a
container's default gateway from the network whose name sorts first, and
`openmapx` and `openmapx-community-<id>` sort before every extension network,
so outbound traffic keeps its route.

Services of different extensions that are on a shared network can reach each other.
A service reachable by the platform can call the internal endpoints of the API and of data-manager.
`openmapx-extensions` is IPv4-only with a fixed subnet, `OPENMAPX_EXTENSIONS_SUBNET` (default `10.231.0.0/24`), and the API never trusts forwarding headers from it: a request from there counts as coming from the container's own address for rate limits and the audit log.
The renderer reads the subnet from `infra/docker/.env` on every render and writes it both into the network and into the API's environment, so the API always excludes the subnet the network was rendered with.
Changing it recreates the network and every container attached to it at the next apply.
A service granted `reachable-by-platform` must therefore tolerate being recreated, with a new address, whenever an operator moves that subnet: keep no state in the container's writable layer that a restart would lose, and let callers reach it by its `openmapx-<service-id>` name, never by address.
A requested platform service that is not enabled gives a warning and no network. After enabling it, apply the extension's service again.

`platform-service:overpass` grants the first enabled built-in in
[OSM query order](../guides/osm-data-queries.md#openconditions). Keep requesting
`overpass` for either engine. The renderer reserves `OVERPASS_URL` (base URL)
and `OPENMAPX_OSM_QUERY_ENGINE` (`regol-server`, `overpass` or `none`) for
this grant, overriding service defaults, saved settings and environment
overrides. POST to `/api/interpreter` on that base. With neither engine
enabled, treat `none` as unavailable. The renderer sets a nonempty
`http://127.0.0.1:1` to prevent older clients from using public defaults.
The grant supplies no public fallback or access to other providers.
Recreate the service to pick up a changed engine.

### `requests`

`requests` is how a third-party service asks for what lies outside the
sandbox without a host-level container field. A first-party manifest may not
use it.

| Field                 | Type                                          | Grant                       |
| :-------------------- | :-------------------------------------------- | :-------------------------- |
| `hostPaths`           | 1 to 16 `{ source, target, readOnly }`        | `host-path:<source>:ro\|rw` |
| `platformServices`    | 1 to 16 ids, only `postgis` and `overpass`    | `platform-service:<id>`     |
| `reachableByPlatform` | boolean                                       | `reachable-by-platform`     |
| `peerServices`        | boolean                                       | `peer-services`             |
| `database.roles`      | 1 to 8 `{ name, privileges, connectionKey? }` | `database-role:<name>`      |

A host path's `source` is an absolute path of `[A-Za-z0-9._-]` segments
without `.` or `..` segments, at most 255 characters, and must already exist
on the host when the extension is installed; its `target` is a normalized
absolute path without `:`, `//` or a trailing `/`. Host networking cannot be
combined with `platformServices`, `reachableByPlatform` or `peerServices`.

### Database roles

Each entry of `requests.database.roles` asks the platform for a PostgreSQL
login in the `openmapx` database:

| Field           | Meaning                                                                                                                                                                                          |
| :-------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`          | The login, `[a-z][a-z0-9_]{2,62}`. Not a reserved name (see below) and not a PostgreSQL keyword that only works quoted, such as `user`, or `none`.                                               |
| `privileges`    | Up to 16 of `create-schema:<schema>`, a schema the role creates and owns, and `use-schema:<schema>`, `extensions` or a schema another role of the same extension creates.                        |
| `connectionKey` | The Docker secret that carries the connection string; `DATABASE_URL` by default. Each role of a service needs its own, and it may not be a `configSchema` property, since the platform fills it. |

A schema name follows `[a-z][a-z0-9_]{0,62}`, and a `create-schema` target is
neither reserved nor a keyword that only works quoted. Reserved for roles and
schemas are `public`, `tiles`, `data_manager`, `drizzle`, `extensions`,
`information_schema`, `postgres`, every name starting with `pg_`, `ext_` or
`openmapx_`, and `osm_search`, `notable_places`, `overture_places`,
`ambient_places` and `overture_embeddings`, each also with `__staging` or
`__previous`.

Across an extension's services:

- at most 8 roles; a role two services request has the same privileges in both;
- each schema is created by one role only;
- a role creates at most 8 schemas and has at most 16 on its search path,
  `extensions` included;
- a service that requests a role also requests the platform service `postgis`,
  where `openmapx-postgis` resolves.

The operations agent provisions each role during the install, through the
PostGIS role helper, with a password it generates and keeps in its own state,
never in the API database, a job or a log. The role logs in with at most 20
connections and has no superuser, database, role, replication or row-security
bypass rights. Its search path is the schemas it creates, the schemas it uses,
then `extensions`. It holds `CREATE` on the database only to create its own
schemas: the database refuses any other schema name and refuses
`CREATE EXTENSION` and `ALTER EXTENSION`, so use what `extensions` holds
(PostGIS, `pg_trgm`, `fuzzystrmatch` and `btree_gist`). PostGIS revokes
connect rights from `PUBLIC` on every database other than `openmapx` at each
start, so the role connects only there. Names belong to the extension that
first installed them: another extension that asks for one of its roles or
schemas is refused before anything changes.

A role an update stops requesting stays, with its schemas. Uninstalling keeps
roles and schemas too, so a reinstall finds its data again.

### Private bundle networks

A first-party bundle whose containers act on user-supplied URLs can leave the
shared network. Members declare `"platformNetwork": false` and the private
networks they share, for example `"privateNetworks": ["dawarich"]`. The
renderer attaches them only to `openmapx-private-<name>` networks, so they
cannot resolve or connect to `openmapx` peers. They keep outbound internet
access through those bridges. Each private network is dual-stack like
`openmapx`, with a stable IPv6 /64 derived from its name inside
`fd4d:5058::/48`.

A built-in that stays on `openmapx` and lists the same private network is a
bridge: Traefik routes to a bundle's web container this way, and the API calls
it. A bridge joins the network only while an enabled member that left
`openmapx` declares it. A default install without the bundle therefore renders
no extra network. Like the extension networks, the network carries traffic both
ways: bundle containers on it can open connections to the bridge. Give that
network only the members that must be reachable, and keep workers on a
separate private network without bridges.

The managed Dawarich bundle is the shipped example:

| Network                             | Members                                                                  |
| ----------------------------------- | ------------------------------------------------------------------------ |
| `openmapx-private-dawarich`         | `dawarich-app`, `dawarich-sidekiq`, `dawarich-postgis`, `dawarich-redis` |
| `openmapx-private-dawarich-ingress` | `dawarich-app`, plus the bridges `traefik` and `api`                     |

The worker, which delivers geofencing webhooks and runs photo imports, can
reach only its own database, Redis, the web app and the internet. The web app,
whose photo-thumbnail proxy fetches a user-configured URL and returns the
response body, can additionally reach Traefik's entrypoints and the API. On
the API that includes the unauthenticated `/api/internal/metrics` counters,
which Traefik otherwise denies publicly.

### `container.healthcheck`

The renderer translates this into a docker-compose `healthcheck` block. `http`
becomes a `curl` probe against `http://localhost:<port><path>`, `tcp` becomes a
port probe, and `exec` runs `command` directly.

Container health is part of the service status and install completion; there is
no separate readiness field.

```json
"healthcheck": {
  "type": "http",
  "path": "/status",
  "port": 8002,
  "interval": "30s",
  "timeout": "10s",
  "retries": 5,
  "startPeriod": "600s"
}
```

| Field         | Type               | Notes                                                                                                                      |
| :------------ | :----------------- | :------------------------------------------------------------------------------------------------------------------------- |
| `type`        | enum               | **Required.** `http`, `tcp`, or `exec`.                                                                                    |
| `path`        | string             | HTTP path to probe (`http` only).                                                                                          |
| `port`        | number             | Port to probe (`http`/`tcp`).                                                                                              |
| `command`     | string \| string[] | Command to run (`exec` only). First-party services may use Compose interpolation; community services render `$` literally. |
| `interval`    | string             | Probe interval, e.g. `"30s"`.                                                                                              |
| `timeout`     | string             | Per-probe timeout.                                                                                                         |
| `retries`     | number             | Failures before "unhealthy."                                                                                               |
| `startPeriod` | string             | Grace period during startup before failures count: useful for engines that build an index on first boot.                   |

## Capabilities and data flow

Three arrays express how a service fits into the stack: the abstract roles it
plays (`provides`), the prepared data it needs (`consumes`), and the data it
publishes for others (`produces`). The renderer matches a consumer's `consumes`
entry to another service's `produces` entry of the same `type` and emits a
hardlink-plan entry so the files are shared without copying. After it renders,
the CLI has data-manager apply the plan; it never links in the data root
itself. When data-manager is not reachable and the plan has links to make or
prune, `data link`, builds and `data update` refuse with the reason, and
`compose up`, `services start` and `services update` go ahead with a warning
to apply the plan once data-manager runs, with `services start` as the path
that applies a plan with links to make or prune. Before starting or recreating a service, the admin
panel reads the plan of the configuration it just applied from the operations
agent (`configuration.hardlinks.inspect`), since it lives in the host's
configuration generation, and has data-manager apply it. Data-manager mounts
only the data root, which confines the links and prunes to it.

### `provides`

Capability strings that integrations and other services match on. The routing
integration requires a `routing-engine`; whether that's Valhalla or OSRM is a
deployment choice, not a code change.

```json
"provides": ["transit-engine", "routing-engine"]
```

Each entry is either a bare string (the common case) or an object
`{ "capability": "routing-engine", "metadata": { ... } }`. The `metadata` slot
is reserved for future runtime layers; the platform does not read it today.

Well-known capabilities: `routing-engine`, `transit-engine`,
`transit-engine-staging`, `geocoder`, `tile-server`, `osm-query`, `database`,
`cache`, `proxy`, `timeline`, `road-conditions-feed`, `llm-inference`, and the data-delivery roles
`osm-data`, `gtfs-data`, `tile-asset-data`. A community service may introduce
new capabilities, but it must namespace them as `<vendor>/<name>` (for example
`acme/routing-engine`). A community manifest with any other capability or
`produces`/`consumes` data type fails validation; `openmapx services
capabilities` lists which names are well-known or namespaced.

### Providing a capability to the platform

The API consumes `osm-query` and data-manager consumes `road-conditions-feed`.
Both use the first exposed port of each eligible provider.

#### OSM query engines

Declare `"provides": ["osm-query"]` and use `"ui": { "category": "osm-query" }`
for the catalog. An enabled engine must be built in or have the approved
`reachable-by-platform` grant, expose a port and avoid host networking.
The platform calls `http://openmapx-<service-id>:<first-exposed-port>`.
The capability does not grant extensions access to an engine.

Implement the Overpass protocol without redirects. Accept form-encoded
`data` containing Overpass QL at `POST /api/interpreter`. Return Overpass JSON
with an `elements` array and the requested tags, centres, members and geometry.
Support the queries in `scripts/osm-query-corpus.json`. Serve Overpass status
text at `GET /api/status` and return 503 while unavailable. An empty successful
result or a runtime `remark` ends the query. Only regol-server identifies its
400 responses with `X-OSM-Query-Engine: regol-server` for the one permitted
retry on local Overpass.

The platform orders all eligible providers using `osmQuery.primaryEngine`.
No integration binding is needed. See [engine order and public requests](../guides/osm-data-queries.md#engine-order-and-public-requests).

#### Road conditions feeds

Data-manager consumes `road-conditions-feed`, the live speeds, closures and predicted profiles it
folds into the routing graph's traffic. A community service provides it when:

- `provides` lists `road-conditions-feed`, as a name or as
  `{ "capability": "road-conditions-feed" }` (the install review and the
  platform read both forms alike);
- the service is enabled and its installation approved
  `reachable-by-platform` (`requests.reachableByPlatform: true`), so it joins
  `openmapx-extensions`, the network data-manager is on;
- it does not use host networking;
- `container.expose` lists a port: data-manager calls the first one, at
  `http://openmapx-<service-id>:<port>`. The platform builds that address from
  the service id and the port; the service cannot name another one.

The platform renders the providers into data-manager's
`OPENMAPX_CAPABILITY_ENDPOINTS` at every apply of data-manager. When several
enabled services provide the capability, data-manager reads the one whose
service id sorts first and logs that several provide it; the install review of
an extension that provides a capability another installed extension already
provides warns about it.

**Token.** Data-manager sends a bearer token only when the extension gives it
one, through an extension setting whose `config[]` entry targets the
capability: `{ "capability": "road-conditions-feed" }`. Such an entry must be
`secret` (usually also `generated`), may be the only entry that targets this
capability, and is accepted only when a service of the same extension provides
it. The platform delivers the value to data-manager as a Docker secret,
`/run/secrets/capability-<32 hex digits>`, derived from the capability and the
extension id. To make the service expect the same value, let the same entry
also target the service's own secret field, for example
`{ "component": "service:my-feed", "key": "FEED_TOKEN" }`. Without such an
entry data-manager reads without a token.

**Documents.** Data-manager reads three documents with `GET`, relative to the
endpoint, and treats each answer as untrusted input:

| Path                        | Read by                                                        | Content                                                                                                                                                                                                                                       | Limits                                                                                                                                                                                           |
| :-------------------------- | :------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/segments/speed.csv`       | the live cycle (10 s timeout), the covered-ways refresh (30 s) | CSV whose first line is `way_id,dir,current_kph,free_flow_kph,los`                                                                                                                                                                            | 32 MiB                                                                                                                                                                                           |
| `/segments/conditions.json` | the live cycle, the covered-ways refresh                       | a JSON object with exactly the fields `schema_version` (`2`), `complete` (`true`), `resolver_version` (string or null) and `conditions` (an array of rows)                                                                                    | 32 MiB; at most 10,000 rows, 1,000,000 objects and arrays and 2,000,000 object fields in the whole document; per row at most 1,000 spans, 10,000 points per span and 1,024 characters per string |
| `/segments/profiles.json`   | the predicted-speed bake (120 s), the covered-ways refresh     | a JSON array of `{ way_id, dir, free_flow_kph, constrained_kph, hourly }`: `way_id` a string of 1 to 20 digits, `dir` `"f"` or `"b"`, finite speeds, `hourly` at most 1,000 numbers or nulls (a profile with other than 168 hours is skipped) | 64 MiB; at most 65,536 profiles, 327,680 object fields and 11,075,584 array values                                                                                                               |

A read fails when the answer is not `2xx` (a redirect is not followed),
declares or sends more bytes than its limit, sends nothing for 15 seconds or
exceeds its timeout, or does not have the shape above; the counts are checked
on the text before it is parsed. The object fields of a conditions document
use at most 4,096 distinct names, counted as written. At most two reads run at
once. Data-manager's
log names the capability and the providing service in each failure, and the
live writer keeps the last good conditions for a few minutes. Without a
provider, its traffic crons do not start.

### Selection dependencies

`selectionDependencies` lists service IDs that must be enabled with this service:

```json
"selectionDependencies": ["postgis", "redis"]
```

The validator rejects duplicate IDs and self-reference. Service selection expands these dependencies transitively, also following
`container.dependsOn`. An uninstalled dependency produces a warning; visited IDs
prevent repeated expansion. This controls enabled selection. Use `container.dependsOn` separately
for Compose startup ordering and health conditions.

### `consumes`

Prepared data the service expects to find mounted at a path. Each entry pairs
with a producer's `produces` entry of the same `type`.

```json
"consumes": [
  { "type": "tile-mbtiles", "mountAt": "/data/mbtiles", "readOnly": true, "required": true },
  { "type": "osm-pbf", "mountAt": "/nominatim/data", "targetFilename": "data.osm.pbf" }
]
```

| Field            | Type    | Notes                                                                                                                                                                         |
| :--------------- | :------ | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `type`           | string  | **Required.** The data type to bind.                                                                                                                                          |
| `mountAt`        | string  | **Required.** Absolute container path; no `..`.                                                                                                                               |
| `instance`       | string  | Optional producer-instance id for multi-instance types (e.g. one OSM extract per region). Omit to bind the default/only instance.                                             |
| `targetFilename` | string  | Optional fixed filename to expose inside the mount, for services with a hard-coded input name (Nominatim's `data.osm.pbf`). The producer dir must then hold exactly one file. |
| `readOnly`       | boolean | Defaults to `false`. Third-party services always receive a read-only mount, and `readOnly: false` is rejected for them.                                                       |
| `required`       | boolean | When `true`, a missing producer makes the render fail. When absent/`false`, a missing producer just omits the mount.                                                          |

### `produces`

Data this service writes for consumers. `sourceDir` is relative to the
producer's data root. In practice the built-in producer for these types is the
`data-manager`.

```json
"produces": [
  { "type": "osm-pbf", "sourceDir": "data/osm" },
  { "type": "gtfs", "sourceDir": "data/gtfs" },
  { "type": "tile-fonts", "sourceDir": "data/tile-fonts" }
]
```

| Field       | Type   | Notes                                                                                                  |
| :---------- | :----- | :----------------------------------------------------------------------------------------------------- |
| `type`      | string | **Required.** The data type produced.                                                                  |
| `sourceDir` | string | **Required.** Directory (relative to the data root) the service writes to.                             |
| `instance`  | string | Optional instance id when the same type is produced more than once. Must match `^[a-z0-9][a-z0-9-]*$`. |

Well-known data types include `osm-pbf`, `osm-pbf-bz2`, `osrm-graph`,
`otp-graph`, `motis-data`, `motis-staging-data`, `motis-feed-proxy-config`,
`gtfs`, `tile-mbtiles`, `tile-fonts`, `pelias-placeholder-data`,
and `pelias-whosonfirst-data`. New types validate fine as long as a producer and
a consumer agree on the string. A single service may ship multiple `produces`
entries of the same `type` only when each carries a distinct `instance`;
duplicate `(type, instance)` pairs are rejected.

## Storage

### `volumes`

Named Docker volumes for state that must survive container restarts (a database
on disk, an Overpass index).

```json
"volumes": [
  { "name": "openmapx-pgdata", "mountAt": "/var/lib/postgresql" },
  { "name": "openmapx-overpass-db", "mountAt": "/db", "backup": true, "backupMode": "tar" }
]
```

| Field        | Type    | Notes                                                                                                                                                                          |
| :----------- | :------ | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`       | string  | **Required.** Must match `^openmapx-[a-z0-9-]+$`. A third-party service must use `openmapx-<serviceId>-<suffix>` so it cannot attach a platform or another extension's volume. |
| `mountAt`    | string  | **Required.** Absolute container path; no `..`.                                                                                                                                |
| `readOnly`   | boolean | Defaults to `false`.                                                                                                                                                           |
| `backupMode` | enum    | `tar` for a volume archive or `pg_dump` for a logical PostgreSQL dump. Required with `backup: true`.                                                                           |
| `backup`     | boolean | When `true`, included in `openmapx backup create`/`restore`/`list`.                                                                                                            |

A volume with `backup: true` must declare `backupMode: "tar"` or `"pg_dump"`.
The mode is invalid without `backup: true`. `pg_dump` additionally requires
literal safe `POSTGRES_USER` and `POSTGRES_DB` identifiers in
`container.environment`; deployment-variable references do not satisfy that
validation. Backup eligibility alone does not prove that an application-level
restore has been tested.

A `pg_dump` image must provide `bash` and `pg_dump` in its execution PATH.
The CLI uses Bash job control and timed stdin reads to stop its owned dump when
the Docker client disconnects. Missing Bash is refused, without an unsupervised
fallback. The shipped PostGIS images provide it. `tar` backups use a separate
helper with Docker's `--init`; the engine must provide `docker-init`.

### `bindMounts`

First-party services mount files from their own directory or a small whitelist
of host references into the container. Community services may not declare any
`bindMounts` entry, including read-only entries; use a namespaced named volume
for persistent state instead, or request an explicit host directory through
`requests.hostPaths`. Each entry names an absolute `source`, container `target`
and `readOnly` mode; approved grants render as read-only or read-write bind
mounts. Paths reaching the Docker socket, secrets directory or agent state stay
unrequestable. See [Grants and networks](#grants-and-networks).

```json
"bindMounts": [
  { "source": "config/config.json", "target": "/data/config.json" },
  { "source": "@infra:data/photon", "target": "/photon/data", "readOnly": false },
  { "source": "@service:pelias:config/pelias.json", "target": "/code/pelias.json" },
  { "source": "@docker-socket", "target": "/var/run/docker.sock" }
]
```

| Field          | Type    | Notes                                                                                                                                                                                                                                                                                                                             |
| :------------- | :------ | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `source`       | string  | **Required.** See the first-party source kinds below. Community services cannot declare this field because all community bind mounts are rejected.                                                                                                                                                                                |
| `target`       | string  | **Required.** Absolute container path; first-party services may use a Compose-variable reference. No `..`.                                                                                                                                                                                                                        |
| `readOnly`     | boolean | Defaults to `true`.                                                                                                                                                                                                                                                                                                               |
| `optional`     | boolean | First-party only. When `true`, the mount is silently dropped at render time if the host source is absent. Used for operator-supplied secrets declared once but materialized only when the file is dropped in place. Not allowed with Compose-variable sources.                                                                    |
| `writableCopy` | string  | First-party only, on a writable (`readOnly: false`), non-optional mount of the service's own file that the container rewrites. An `@infra:data/<path>` where render keeps a writable copy, seeded from the release's file or the operator's override and seeded again only when that seed changes. The container mounts the copy. |

A relative or `@service:` source names a file the release ships. The
ops-agent's bundle embeds it (`pnpm generate:service-files` lists every one,
and CI checks that the list is current). Render writes it, or the
operator's override, into the generation's content-addressed service-file tree
in `infra/docker/state/ops-agent/service-files`, which the container mounts
read-only (files 0444, scripts 0555, directories 0755). After adding or
changing such a file, run `pnpm generate:service-files` and commit the result.

The `source` may be one of the forms below. These are validator capabilities,
not permission for an application service to take host authority. Repository
policy confines the Docker socket and registry credentials to `ops-agent`;
application services use typed operations-agent requests. Run
`pnpm check-ops-authority` when changing this wiring.

| Source kind                       | Available to         | Behavior                                                                                                                                                                |
| :-------------------------------- | :------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Relative path (`config/foo.json`) | **built-in only**    | Resolved against the service's own directory. No `..`, no absolute paths.                                                                                               |
| `@docker-socket`                  | **built-in only**    | Mounts the host's `/var/run/docker.sock`.                                                                                                                               |
| `@service:<slug>:<rel-path>`      | **built-in only**    | Mounts a path from another built-in service's directory (shared config). The renderer fails fast if the named service is unknown or the path escapes its directory.     |
| `@infra:<rel-path>`               | **built-in only**    | Resolves against `infra/docker/`: the directory the compose file renders into. Used to bind the shared `infra/docker/data/` tree.                                       |
| `${VAR}` / `${VAR:-default}`      | **first-party only** | Compose-variable reference passed through verbatim; Docker substitutes it at `up` time. Third-party manifests cannot let the deployment environment choose a host path. |

## `exposure`

By default a built-in service is reachable only on the private `openmapx`
network, by its project-unique name (`http://openmapx-valhalla:8002`; see
[Network names](#network-names)). A community service is reachable only on its
own isolated community network. Nothing is published to the host or
the internet unless the manifest opts in, in one of two ways.

```json
"exposure": {
  "hostPorts": [
    { "container": 8080, "host": 8080, "bindAddress": "127.0.0.1" }
  ],
  "proxy": {
    "enabled": true,
    "pathPrefix": "/tiles",
    "stripPrefix": true,
    "middleware": ["tiles-cache@file"]
  }
}
```

### `exposure.hostPorts`

Publishes a container port on the host.

| Field         | Type       | Notes                                                                                                                                                           |
| :------------ | :--------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `container`   | number     | **Required.** Port inside the container.                                                                                                                        |
| `host`        | number     | **Required.** Port on the host.                                                                                                                                 |
| `protocol`    | enum       | `tcp` (default) or `udp`.                                                                                                                                       |
| `bindAddress` | IP address | An IPv4 or IPv6 address; recommended `127.0.0.1` (loopback). The admin install preview flags a non-loopback bind as **publicly accessible** before you confirm. |

### `exposure.proxy`

Attaches Traefik routing so a path prefix under your domain reaches the
container: the common case for first-party HTTP services. It is unavailable to
community services because they cannot claim routes on the platform origin.
Enabling the proxy requires `container.expose` to declare at least one port
(otherwise validation fails).

| Field              | Type     | Notes                                                                                                                                                                                                                                |
| :----------------- | :------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`          | boolean  | **Required.** First-party only; when `true`, requires `container.expose`.                                                                                                                                                            |
| `host`             | object   | Optional `{ "default": "tiles.{domain}", "configKey": "hostname" }`. The default is a validated hostname template; at most one `{domain}` token is allowed. `configKey`, if present, must name a declared non-secret string setting. |
| `pathPrefix`       | string   | HTTP prefix Traefik routes here. Must match `^/[a-zA-Z0-9._\-/]*$`.                                                                                                                                                                  |
| `stripPrefix`      | boolean  | If `true`, the prefix is stripped before forwarding.                                                                                                                                                                                 |
| `middleware`       | string[] | Traefik middleware names (e.g. `tiles-cache@file`).                                                                                                                                                                                  |
| `priority`         | number   | Higher wins when rules overlap. Use a low value for catch-all routes.                                                                                                                                                                |
| `additionalRoutes` | array    | Extra routers pointing at the same backend. Each entry sets exactly one of `path` (exact match) or `pathPrefix`, plus optional `middleware`.                                                                                         |

A proxy with `host` routes by the resolved hostname and can also use a
`pathPrefix`. Without `host`, it uses the stack's normal domain. `stripPrefix`
requires a path prefix when host routing is configured. The renderer validates
the resolved hostname and rejects unresolved environment references in the
hostname override; it never accepts an arbitrary Traefik rule from that field.

## `configSchema`

A JSON Schema object describing operator-facing settings. The admin panel
renders a form from it, persists values to the database, and the resolver merges
them into the rendered `container.environment` so they reach the running service
as environment variables.

```json
"configSchema": {
  "type": "object",
  "properties": {
    "BUILD_ELEVATION": { "type": "boolean", "default": true, "title": "Build elevation data" },
    "BUILD_ADMINS": { "type": "boolean", "default": true, "title": "Build admin boundaries" }
  }
}
```

The form supports `boolean` (switch), `enum` (select), `string`/`number`/
`integer` (text input), and `format: "url"`. A `default` populates the form when
no value is persisted.

The schema's root `required` list names settings the operator must supply
before the service runs, for example an instance id or an upstream API key. A
required key needs a non-empty value from the form or the environment, or, for a
secret, a stored credential. Applying a configuration that enables the service
without one is refused with an error naming the service and each missing key:
the agent logs it, `openmapx compose render` prints it, and the admin panel
shows it in the administrator's language (the API answers 409 with code
`REQUIRED_SETTINGS_MISSING` and a `missingSettings` list of service ids and
keys).
A service that is not enabled is not held to its `required` list, and the list
is not part of the value check, so a partly configured service does not make
other configuration invalid. A schema default of `""` does not satisfy it.

A property may also carry `"x-openmapx-secret": true` to mark it as sensitive.
Secret keys are excluded from the env/database cascade below; instead the admin
panel's credential vault stores them encrypted and the renderer materializes each
one as a file-based Docker `secret`, mounted into the container and read by the
service through a `<KEY>_FILE` environment variable. See the
[service credential vault](../administration/services-administration.md) for the
operator workflow.

Redis authentication is a platform-owned special case rather than a manifest
author capability. Compose rendering bootstraps a canonical 32-byte random
password under the host-only `0700` `infra/docker/secrets/` boundary, keeps the
source file readable for non-root containers, and mounts it only into Redis,
`api`, and data-manager. Those clients must read the exact bytes from
`REDIS_PASSWORD_FILE`; whitespace, malformed base64url, symlinks, non-regular
files, empty files, and oversized files fail closed. Rotation is performed only
through `openmapx compose rotate-redis-password --confirm-clients-stopped`,
after stopping `api` and data-manager. Password and derived ACL candidates are
both durable before the password commit, but their individual atomic renames are
sequential rather than a two-file transaction. Successful render/rotation paths
reread and reconcile the pair after concurrent changes. If a crash or target
integrity race interrupts the pair, keep clients stopped, repair or quarantine
the invalid ACL target, and run `openmapx compose render` before recreating
Redis. Wait for its authenticated health check before restarting either client;
never delete the password first or place it in a manifest URL, environment
value, command, label, or health-check text.

Each declared key resolves through a three-layer cascade at render time, highest
priority first:

| Priority | Source               | Where it lives                              |
| :------: | :------------------- | :------------------------------------------ |
|    3     | Environment variable | `SERVICE_<ID>_<KEY>` in `infra/docker/.env` |
|    2     | Database             | the admin panel's per-service config form   |
|    1     | Schema default       | `configSchema.properties.<key>.default`     |

Config keys are UPPER_SNAKE; manifest validation refuses others. The env-var
name is `SERVICE_` + the uppercased service id (hyphens become underscores) +
`_` + the config key as is: for `valhalla` and key `BUILD_ELEVATION`, that's
`SERVICE_VALHALLA_BUILD_ELEVATION`. Nonempty environment overrides win. Empty values are treated as unset.
A schema default does not overwrite an existing `container.environment` default
for the same key; explicit database or environment settings still do. Because the cascade runs
at render time, a changed value takes effect only after a re-render and apply;
see [Managing services](../install/managing-services.md#configuring-a-service)
for the full workflow.

## `envVars`

Documents environment variables an operator may need to provide. This is
documentation surfaced in the admin UI: it is **not** enforced.

```json
"envVars": [
  { "name": "POSTGRES_PASSWORD", "required": true, "description": "Database password" },
  { "name": "PHOTON_REGION", "required": false, "default": "planet" }
]
```

## `ownsSchema`

Declares the Postgres schema this service owns and migrates itself, idempotently,
on boot. The value must be a lowercase Postgres identifier that starts with a letter and
has at most 63 characters (`[a-z][a-z0-9_]{0,62}`).

For community services, reserved names and prefixes from
[Database roles](#database-roles) are refused for `ownsSchema` too.

```json
"ownsSchema": "conditions"
```

### Boot-migration pattern

When a service declares `ownsSchema`, it is responsible for creating and evolving
its schema before serving traffic. Run initial DDL under the service's own DB
role, and use ordered migrations for subsequent changes:

```sql
CREATE SCHEMA IF NOT EXISTS conditions;
CREATE TABLE IF NOT EXISTS conditions.observations (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id   text NOT NULL,
  observed_at timestamptz NOT NULL,
  geometry    geometry(Geometry, 4326) NOT NULL,
  payload     jsonb NOT NULL
);
```

**Platform contract**: the platform applies no migration and grants nothing. It
is entirely the service's responsibility to create and migrate its schema. A
service must write only under the schema it declares: cross-schema writes by a
community service are not permitted.

**Namespace isolation**: each service owns exactly one schema. If a service needs
multiple schemas, it should either consolidate them or be split into separate
services with separate manifests.

The declaration does not create a database role or connect the service to
Postgres. A third-party service gets both by requesting a role with the
privilege `create-schema:<its schema>` and the platform service `postgis`
(see [Database roles](#database-roles)); without them it has no platform
database reach.

## Personal-data storage declarations

`subjectData` uses the same declaration shape as an integration:
`storesPersonalData`, `strategy`, `registrationIds` and `operatorInstructions`.
The repository's `pnpm check-subject-data` requires it for built-in services,
although the portable service schema makes it optional. For a service without
personal-data storage:

```json
"subjectData": {
  "storesPersonalData": false,
  "strategy": "not_personal",
  "registrationIds": [],
  "operatorInstructions": null
}
```

Use `collector` with actual privacy-catalogue registration IDs for automated
handling, or `operator_task` with instructions for manual handling. This metadata
does not implement export, deletion or backup cleanup.

## `buildCommand`

Only built-in services can declare this field. Community manifests that include it fail validation.

An optional operator-facing build hook for engines that need a prepared graph or
tile set before they can boot. Built-in services declare the
`openmapx services build <id>` command here, and the CLI runs the matching
Dockerized build handler. Today this is used by `osrm`, `otp`, `motis`,
`pelias`, and `tileserver`.

```json
"buildCommand": "openmapx services build tileserver"
```

## `buildImages`

Only built-in services can declare build images. Community manifests must omit this field.

Helper images the build handler runs, keyed by role. Each entry needs an
`image`, a `tag`, and a mandatory `digest`, so a build host and a serving host
on the same revision run identical tooling. Renovate refreshes the digests the
same way it refreshes `container`.

```json
"buildImages": {
  "planetiler": {
    "image": "ghcr.io/onthegomap/planetiler",
    "tag": "0.10.2",
    "digest": "sha256:cf32202dbc001a9ab4bc11534b642b13de3798179817da8558e567a3d13dd403"
  }
}
```

## `ui`

Hints for the admin catalog.

```json
"ui": { "category": "routing", "icon": "icons/valhalla.svg" }
```

| Field      | Type   | Notes                                                                                                                                    |
| :--------- | :----- | :--------------------------------------------------------------------------------------------------------------------------------------- |
| `category` | string | Groups the service in the catalog. Used today: `infrastructure`, `application`, `routing`, `transit`, `geocoding`, `tiles`, `osm-query`. |
| `icon`     | string | Path to an icon under the service's directory.                                                                                           |

## Quality tiers

`quality` is a display and catalog label, not an authorization input. The
security boundary is provenance: the registry passes `firstParty: true` only
for manifests shipped in this repository's `services/` tree, and
`firstParty: false` for manifests in the agent's community store, which the
operations agent validates before it installs a repository and again whenever
it reads the tree.
The validator enforces the invariant in both directions: a first-party
manifest must declare `quality: "built-in"`, and a third-party manifest must
declare `quality: "community"`. A manifest cannot grant itself first-party
privileges by changing this field, and there is no self-declared "verified"
label: verified trust is a store tier the host derives from digest pins. A
third-party service's security rating is likewise recomputed from the grants its
installation approved, not read from the manifest; see
[Service security rating](../administration/community-extensions.md#service-security-rating).

| Origin                                                        | Sandbox                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| :------------------------------------------------------------ | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| First-party (`services/`, `quality: "built-in"`)              | May use first-party-only host privileges and special sources such as `@docker-socket`, `@service:`, `@infra:`, host networking, privileged mode, and reviewed private bundle networks.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Third-party (agent's community store, `quality: "community"`) | One isolated per-service network, plus the extension networks its approved grants name; no bind mounts of any kind, deployment `envFile`, Compose-variable bind paths, or Traefik proxy routes. Host networking, privileged mode, devices, a GPU, added capabilities, a logging driver and everything under `requests` are grants: the service renders only once its installation approved each of them, and a requested host path that is, lies inside or contains the Docker socket, `/run`, `/var/run`, `/var/lib/docker`, `/var/lib/containerd`, `/root/.docker`, `/etc/docker`, `/proc`, `/sys`, `/dev` or a `.docker` directory is refused (`host_authority_path`); named volumes must use `openmapx-<serviceId>-<suffix>`, and network aliases may not collide. Every community container also has a required memory limit, a process limit and `no-new-privileges` (see below). |

The third-party rules apply at validation and again at render time. Community
services must migrate persistent state to a namespaced named volume; operator
configuration should use `configSchema`, and secret fields are delivered as
`/run/secrets/<KEY>` with `<KEY>_FILE` set rather than by exposing
`infra/docker/.env`. The renderer also checks cross-service volume and
network-alias collisions.

Every community container runs with resource limits and without the ability to
gain privileges, so one extension cannot starve the host that runs every other
service:

- `container.memory` is required and must be a literal size of at least `6m` (Docker's minimum), such as
  `"512m"` or `"1g"`. The renderer writes it as the container's memory limit.
- The renderer sets `deploy.resources.limits.pids: 512` beside the memory
  limit, which caps the processes and threads one container may hold. Compose
  refuses a service-level `pids_limit` next to `deploy` limits, so the cap lives
  there. The value is the platform's and has no manifest field.
- The renderer sets `security_opt: ["no-new-privileges:true"]`, so a process
  cannot gain privileges through a setuid binary or file capability.
- Every community service gets `cap_drop: ["ALL"]`. A shorter `capDrop` list
  cannot weaken this default. Only names requested in `capAdd` and approved
  individually appear in `cap_add`. Requesting `ALL` fails with
  `cap_add_all_forbidden`. For example, raw sockets require `capability:NET_RAW`.
  Set file ownership at build time and use a non-root `USER` where possible.
  Switching users at startup can require `SETUID` and `SETGID`.

First-party services keep whatever memory and process limits their manifests
declare; the renderer adds no process limit to them. It does give them the same
`no-new-privileges` lock, except for the services in
`BUILT_IN_SERVICES_WITHOUT_PRIVILEGE_LOCK` in
`packages/core/src/services/compose-renderer.ts`. Those run third-party images
whose start-up no automated check exercises yet. A service leaves that list once
it has been started with the lock and found healthy, and a new first-party
service gets the lock unless it is shown to need privilege escalation. The lock
has no manifest field.

Community services retain namespaced named-volume persistence and outbound
internet access through their isolated bridge network. They cannot reach the
private `openmapx` network, claim platform routes through Traefik, or interpolate
deployment environment variables: every `$` in every string and object key of a
community service's rendered Compose entry (command, entrypoint, environment,
working directory, user, shared-memory size, published ports, mount paths,
health-check fields and dependencies) is rendered literally. The renderer
escapes the finished entry rather than a list of fields, so a field added later
is covered too.

## Validation at a glance

The schema enforces, among other rules:

- `id` matches `^[a-z0-9]+(-[a-z0-9]+)*$`, is at most 48 characters, and equals the directory slug.
- Unknown top-level keys are refused.
- A third-party manifest declares `platform` (a `major.minor` protocol this host supports), a semantic `version`, and `quality: "community"`.
- `image` matches `^[a-z0-9]([a-z0-9._\-/])*$` (no tag suffix); `tag` matches `^[a-zA-Z0-9._-]+$`.
- Volume names match `^openmapx-[a-z0-9-]+$`.
- Every `mountAt` and `target` is absolute and free of `..`.
- A first-party `bindMounts.source` is a relative path, a known first-party special source, or a Compose-variable reference: nothing else. Community services may not declare `bindMounts`; use a namespaced named volume for persistent state, or request a host directory with `requests.hostPaths`.
- `capAdd` entries come from the fixed capability allowlist; `devices` match `/dev/<name>`. For a third-party service each is a grant its installation must approve.
- First-party `exposure.proxy.enabled: true` requires at least one `container.expose` port; community services cannot enable the platform proxy.
- Duplicate `(type, instance)` pairs in `produces` are rejected.
- Community services never join `openmapx`, including when a manifest is handed directly to the renderer; they join the extension networks only with the matching approved grant (see [Grants and networks](#grants-and-networks)). `requests.platformServices` may name only `postgis` and `overpass`, and a `requests.hostPaths[].target` is a normalized absolute path without `:`.
- `privateNetworks` and `platformNetwork` are first-party-only and cannot be combined with host networking. Private network names are DNS-label-shaped; `platformNetwork: false` requires at least one private network.
- `exposure.hostPorts[].bindAddress` is an IPv4 or IPv6 address (no hostnames, ports or Compose references). Community ports without one bind to `127.0.0.1`.
- A service has at most 512 configuration fields: its `configSchema` properties and `OPENMAPX_MEMORY_MIB` and `OPENMAPX_CPU_LIMIT`, which the platform adds. A third-party manifest with more is refused before installation, naming the service and the limit.
- Third-party services must declare `container.memory` as a literal size of at least `6m` (`k`, `m` or `g` unit); a Compose reference is rejected.
- Third-party services may not use bind mounts, deployment `envFile`, a writable `consumes` mount (`readOnly: false`), Compose-variable bind paths, platform proxy routes, or deployment-variable interpolation anywhere in their rendered Compose entry. Their `consumes` mounts are always read-only, and their volume names and network aliases are isolated from platform-owned names. Host networking, privileged mode, devices, a GPU, added capabilities, a `logging` block, host paths, platform services, peer networks and database roles are valid in a third-party manifest, but each is a grant: the renderer refuses the service until its installation approves every grant it derives.

In a third-party manifest, a capability or data-type string that is neither
well-known nor namespaced as `<vendor>/<name>` is an error.

## Configuration generation ownership and outcomes

CLI rendering and trusted ops configuration apply share a single writer boundary
in core. `withConfigurationGenerationWriter(infraDir, run, signal?)` acquires
`state/ops-agent/configuration/.writer` before reading inputs and holds it through staging,
initialization/pruning, pointer activation, follow-up files and cleanup. Its
callback may commit once. Standalone `commitConfigurationGeneration` and
`initializeConfigurationGenerations` acquire the same ownership.

Ownership uses exclusive directory creation on Linux/macOS local POSIX storage,
with a five-second acquisition deadline. There is no lease expiry or automatic
lock stealing. A killed process leaves the lock in place and subsequent writers
fail closed. Operator recovery must stop **all** CLI and agent writers before
inspecting and removing an interrupted lock; neither startup nor a contender
removes it. Network filesystems and Windows are not qualified. All writers must
run as the stack's user against the same physical infrastructure directory.

All API full-snapshot operations (`stack.render`, `serviceSelection.apply`,
`serviceConfig.apply`, `integrationConfig.apply`, `vault.apply`) require
`expectedCurrentRevisionId`; `null` deliberately means no applied pointer. The
API obtains it through typed `configuration.inspect` **before** preparing the
complete input. Observation and activation both acquire the shared writer
boundary. Activation compares the revision before any desired-selection effect
and again at pointer activation. CLI preparation reads the applied configuration
inside the same writer ownership, so it needs no separate observation request.

The condition is distinct from the candidate `revisionId` and manifest authority
revision. Each of these operations carries its payload beside it in the API's
authenticated request and names it by `payloadDigest`; the agent refuses a
payload that does not match, and its journal keeps only the digest. Strict
operation parsing and its fingerprint bind the condition through execution. Missing conditions are rejected; there is no
compatibility parser. CLI renders create fresh identities even for repeated
content, preventing an old condition from becoming true again through content
reuse. A conflict leaves the current generation and its follow-up files intact.
The API observation returns the current revision, platform settings and bounded
fingerprints of named integration projections. At startup the API requests
`includeServiceSelection` to recover enabled service IDs and OSM engine IDs and
ports from that same generation's Compose file. This survives an in-place apply
followed by a restart with stale container environment variables. If inspection
fails, the API keeps its rendered seed and retries. The agent never sends the
Compose file, arbitrary environment values or service secrets.
A direct replay whose initial condition is no longer current conflicts; duplicate
accepted operations use the existing journal's settled result.

Configuration ops return `ConfigurationApplyResult`: `outcome: "committed"`
with the revision, enabled service IDs, `followUp: "complete" | "failed"` and
`cleanupFailed`, or `outcome: "not_committed"` with `reason: "conflict" | "busy" |
"failed"`, optional `currentRevisionId`, and `cleanupFailed`. The pointer rename
is the commit point; subsequent synchronization, follow-up or cleanup errors
retain commit evidence. A completed result after cancellation still carries that
evidence. Failed transport or lost journal evidence remains unknown, never proof
of non-commit. There are no automatic mutation retries.

The API prepares an immutable candidate from the strictly owned desired rows and
source snapshot. Desired writes and their actual row-version receipts share the
original database transaction. Recovery resumes that original candidate and
observes already-attempted operations; it never rebuilds a snapshot or submits a
new compensation intent. `applyTrustedConfiguration` retains its successful
return shape and throws `TrustedConfigurationApplyError` for incomplete outcomes.
Conflict, unknown or incomplete recovery requires reconciliation.

## Where to go next

- **[Managing services](../install/managing-services.md)**: enable, render, run,
  configure, and expose the services you've written.
- **[How it works](../overview/how-it-works.md)**: the service/integration model
  and the capability binding that ties them together.
