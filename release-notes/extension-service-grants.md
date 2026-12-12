---
impacts: [breaking, migration, security, operator-action]
---

## What changes

### One install review

Installing or updating an extension now goes through one review, in the admin
panel or with `pnpm openmapx ext preview`. It shows, for each service, the
grants it asks for, with host-level grants marked, its host ports, image
digest, repository commit and rating; each integration with its archive
digest and whether it runs code in the API or in the browser; the extension's
settings and where each goes; the database roles with the schemas they
create; and, for an update, what changes against the installed version. It
ends in a confirmation fingerprint. An install needs that fingerprint
(`confirmation` in the API, `--confirmation` in the CLI) and the required
settings. An update needs it when it adds a grant, a host port, a required
setting or an integration, adds code that runs in the API or the browser to an
integration that had none, or comes from a source of another trust level;
without it, the update job refuses such an update before it changes anything
and names what was added. In the admin panel, a community extension also needs
the administrator to tick that they trust its author. `--host-port-confirmation` and the
request field `hostPortConfirmation` are gone. A review with problems (a
missing host directory, a name another extension owns, a setting limit) has no
fingerprint.

By default an update first takes a full backup named
`pre-extension-update-<job id>`; the request field `backup: false` skips it.

### What a community service may request

A community service manifest may now ask for host directories
(`requests.hostPaths`), host networking, devices, a GPU, added Linux
capabilities, privileged mode, a logging driver, platform services
(`requests.platformServices`, `postgis` and `overpass` only), to be reachable
by the platform (`requests.reachableByPlatform`), a network with the other
services of its extension (`requests.peerServices`) and database roles
(`requests.database`). Each is a grant the administrator approves in the
review; validation no longer refuses them. The approved grants are recorded
with the extension's service repository, and a service is rendered only while
every grant it derives is approved. `bindMounts` stay refused for community
services, and a host path that is, lies inside or contains the OpenMapX
checkout, the Docker socket, `/run`, `/var/run`, `/var/lib/docker`,
`/var/lib/containerd`, `/root/.docker`, `/etc/docker`, `/proc`, `/sys`, `/dev`
or a `.docker` directory cannot be requested. An approved host directory must
already exist on the host: the review names one that does not, and offers no
fingerprint until it is created.

Community services are now loaded only from the operations agent's records of
the repositories it installed. A repository checkout placed by hand in the
community store is no longer loaded.

### Fixed networks

A community service keeps its own network, which no built-in service joins.
The per-service bridges that built-in services joined for OpenConditions, and
the manifest field `communityNetworkAccess` that declared them, are removed.
Instead there are fixed networks, each joined only through a grant:

| Grant                   | Network                        | What it lets the container reach                                  |
| :---------------------- | :----------------------------- | :---------------------------------------------------------------- |
| `platform-service:<id>` | `openmapx-ext-<id>`            | that built-in service (`openmapx-postgis` or `openmapx-overpass`) |
| `reachable-by-platform` | `openmapx-extensions`          | `api` and `data-manager`, which can then call the service         |
| `peer-services`         | `openmapx-peers-<extensionId>` | the other services of the same extension                          |

Services of different extensions on a shared network can reach each other. On
each of these networks a service answers only to `openmapx-<service id>`.
`openmapx-extensions` has a fixed IPv4 subnet, `10.231.0.0/24`, which
`OPENMAPX_EXTENSIONS_SUBNET` in `infra/docker/.env` can move. The API never
trusts forwarding headers from that subnet, whatever `TRUST_PROXY_RANGES`
says, so a community container cannot choose the client address that rate
limits, sessions and the audit log see; the sign-in path now also takes the
client address the API resolved instead of reading `X-Forwarded-For` itself. A
container granted host networking does reach the API as a trusted proxy would;
the review says so. Community containers drop every Linux capability and get
back only the ones granted as `capability:<NAME>`.

### Database roles for extensions

A service that requests a database role gets a PostgreSQL login of its own in
the `openmapx` database, which the operations agent creates during the install
with a password it generates and keeps in its own state. The service receives
the connection string as a Docker secret (`/run/secrets/DATABASE_URL`, or the
role's `connectionKey`, with `<KEY>_FILE`); it never appears in the Compose
file, the environment, a job or the audit log, and an administrator cannot set
it as a credential (`409 MANAGED_BY_PLATFORM`). Such a role:

- creates only the schemas its `create-schema` privileges name, at most 8, and
  has those schemas, the ones it uses and `extensions` (where PostGIS lives) on
  its search path;
- cannot run `CREATE EXTENSION` or `ALTER EXTENSION`;
- has at most 20 connections;
- connects only to the `openmapx` database: PostGIS revokes connect rights
  from `PUBLIC` on every other database at each start.

Admission refuses a role or schema name that is reserved or a PostgreSQL
keyword that only works quoted (`user`, `none`), more than 8 roles per
extension, and a role requested by a service that does not also request the
platform service `postgis`. A role an update stops requesting stays, with its
schemas.

### Extension settings

An extension manifest's `config[]` entries are now settings of the whole
extension. The review asks for the required ones; a generated secret is
created once, at the first install, and kept across updates and reinstalls.
An install or update that fails and is rolled back removes the rows it added
and leaves the stored rows as they were, including those a keep-data
uninstall left for a reinstall. A failed update keeps only a generated secret
of a setting the installed version does not declare, which that version never
reads, so the next attempt meets the same value its services set up data with.
Values reach every service, integration and capability consumer their entry
targets; secrets reach services as Docker secrets and integrations through
`ctx.secrets.get`. A component key an extension setting manages cannot be
changed in the service or integration forms (`409 MANAGED_BY_EXTENSION_SETTING`,
with the extension id and the setting key). `GET` and
`PUT /api/admin/extensions/:id/settings` read and change them; a change is
checked against the fields it reaches (`400 INVALID_EXTENSION_SETTING`) and
applies every enabled service it reaches. After the install, settings are
changed with **Settings** on the extension's row under **Admin → Extensions →
Installed**, or through that route; the CLI has no command for it. The service
and integration forms label a field an extension setting manages as such.

Service ids, integration ids, database roles and schemas now belong to the
extension that first installed them, and another extension that asks for one
is refused before anything changes. The extension ids `catalog`, `install`,
`install-preview`, `installed`, `refresh-catalog`, `retained`, `sources` and
`update` are reserved.

Uninstalling an extension still removes its containers, repositories,
integrations and networks. Whether its settings, database roles and schemas,
volumes and name claims are kept, so a reinstall finds them again, or deleted
is the administrator's choice at uninstall; see the note "Extension store,
trust and lifecycle" (`extension-store-lifecycle.md`). Before an extension's
data can be removed, a database that a restore kept beside `openmapx`
(`openmapx__previous`) must be dropped if an extension's role still owns
anything in it.

### Health and failures

`services.inspect` reports each container's health, start time and restart
count, and the admin service list and detail show a `health` value. An
install waits up to 15 minutes for its started services: a service with a
health check must be healthy; one without must be seen running, unchanged,
for 30 seconds. A container that Docker restarts fails the wait at once (a
service with a health check at its third restart). A failed install or update
is rolled back. When an undo step cannot finish, the job stays pending
recovery, retries after 2, 10 and 30 minutes, and every other extension
change is refused meanwhile with a message naming that job; after the
automatic retries, **Retry recovery** on the job in Activity or
`pnpm openmapx extensions recover <jobId>` tries again. A job finishing its
rollback cannot be cancelled: Activity offers no **Cancel** for it and the API
answers `409 JOB_RECOVERY_PENDING`, also after an API restart.

A rollback undoes only the job's own change. It removes from the service
selection only the services the job added, keeping a change an administrator
made since; a service deselected since is left stopped instead of restarted
and named in the job's log and result. When the selection names a service
that is no longer installed, the rollback stops pending recovery and names it
rather than overwriting the selection. A failed first install removes the
volumes it created, never those kept from an earlier uninstall; a failed
update removes the volumes the update created, never the installed version's.

### Road-conditions feed

Data-manager reads live traffic from whichever installed service provides the
capability `road-conditions-feed`, at the address the platform renders into
its `OPENMAPX_CAPABILITY_ENDPOINTS` (always set, `{}` without a provider; a
malformed value stops data-manager at start). It no longer reads
`OPENCONDITIONS_URL` or `OPENCONDITIONS_OPERATOR_TOKEN`. The API no longer
includes the OpenConditions integrations. Data-manager treats the feed as
untrusted input: it follows no redirect, stops a read that stalls or exceeds
32 MiB (64 MiB for profiles), and refuses a document of another shape or with
more than 10,000 conditions or 65,536 profiles. Without a provider its traffic
crons do not start. With several, it reads the one whose service id sorts
first; the install review of an extension providing a capability another
installed extension already provides warns about it.

### OpenConditions

Install OpenConditions `0.10.0` from the extension store. Follow the
[OpenConditions installation instructions](../docs/docs/administration/community-extensions.md#installing-openconditions)
for a fresh setup and the settings to keep or remove.

When updating from `0.9.0`, keep the database, instance ID and secrets.
Approve the new `openconditions_federation` database role and let the updated
ingest service apply the migrations before enabling federation.

### Other changes

- The five operations-agent kinds `extensionDatabase.provision`,
  `extensionDatabase.remove`, `extensionVolumes.inspect`,
  `extensionVolumes.remove` and `extensionNetworks.remove` are new.
- The review refuses a volume name that another extension's service declares
  or that falls in the names of a service id another extension claims, and an
  install refuses before any change when such a volume already belongs to
  another extension.
- An instance holds at most 192 community services (until now 256), so that
  with the built-ins every service fits the operations agent's listings and
  the default extensions subnet; the review names the limit and offers no
  confirmation past it. A smaller `OPENMAPX_EXTENSIONS_SUBNET` limits further
  how many services granted `reachable-by-platform` may join
  `openmapx-extensions`: its addresses less the network, broadcast and gateway
  addresses, `api` and `data-manager` (11 in a `/28`, 251 in the default
  `/24`). The review refuses an install or update past that and names the
  setting.
- `/api/internal/metrics` answers 404 to a peer on the extensions network.
- The `postgis` service mounts a new script, the extension role helper, and is
  recreated once at the update.
- A service may now have 512 configuration fields instead of 128.
- The audit log has the actions `extension.settings.update` and
  `job.recovery.retry`.
- Secrets typed into the review dialog are sent at once or fail while
  offline, and are never kept in the browser's offline cache.

### API changes

- `POST /api/admin/extensions/install` takes `id` or `manifestUrl`,
  `confirmation` and optional `settings`; `hostPortConfirmation` is removed.
- `POST /api/admin/extensions/:id/update` replaces
  `POST /api/admin/extensions/update/:id`; it takes
  `{ confirmation?, settings?, backup? }` or no body and answers `404` for an
  extension that is not installed.
- `POST /api/admin/extensions/install-preview` answers the review described
  above: per-service `grants`, `databaseRoles`, `missingHostPaths`,
  `providedCapabilities`, `integrations`, `code`, `settings`, `changes`,
  `warnings`, `problems`, `sourceUrl`, `changelog` and a `confirmation` that
  is null when there are problems.
- The service security rating's `requiresBuiltIn` is replaced by `grants`; the
  rating now scores a service's grants.
- New: `GET` and `PUT /api/admin/extensions/:id/settings` (the `PUT` needs an
  `Idempotency-Key` header; reusing one with other values answers 409 with
  `IDEMPOTENCY_KEY_REUSED`), and `POST /api/admin/jobs/:id/retry-recovery`.
- New refusal codes: `MANAGED_BY_EXTENSION_SETTING`, `MANAGED_BY_PLATFORM`,
  `INVALID_EXTENSION_SETTING`, `IDEMPOTENCY_KEY_REUSED`.
- `POST /api/admin/jobs/:id/cancel` answers `409 JOB_RECOVERY_PENDING` for an
  extension job pending recovery, and the job list and detail report such a
  job with `cancelable: false`.
- The preview, install and update routes answer a refusal the platform raises
  before the review with a `code` and its reason as `error`, instead of a
  generic text: `EXTENSION_ID_RESERVED`, `EXTENSION_PLATFORM_UNSUPPORTED`,
  `EXTENSION_REVOKED`, `EXTENSION_MANIFEST_INVALID`, `EXTENSION_NAME_OWNED`,
  `EXTENSION_REPOSITORY_REJECTED` (with the repository's problems),
  `EXTENSION_INTEGRATION_REJECTED` and `EXTENSION_REFUSED`. Install and update
  also answer `EXTENSION_REVIEW_PROBLEMS` and `EXTENSION_REVIEW_STALE`, and
  check entered values against the fields they reach before they queue a job,
  with the settings route's `400 INVALID_EXTENSION_SETTING`; an update without a
  confirmation reads the review for that when it is given values. Other
  failures keep the generic text.
- In the `missingSettings` list that `REQUIRED_SETTINGS_MISSING` error bodies
  carry, each service's `keys` may now hold 512 keys instead of 64. The
  shared error schema of nearly every operation in the OpenAPI document widens
  accordingly; a client that validates responses strictly sees the larger
  bound.
- Admin service summaries and details gain `health` (`healthy`, `unhealthy`,
  `starting`, `none` or `unknown`); a resolved configuration value can have the
  source `extension`.
- The service manifest field `communityNetworkAccess` is removed.

### Database

The API's database baseline is regenerated: its audit-action check gains
`extension.settings.update` and `job.recovery.retry`. No released version of
OpenMapX precedes this baseline.

## Who is affected

Operators who install community extensions, and anyone running OpenConditions
with an earlier version of OpenMapX; authors of community services and extensions;
maintainers of clients of the extension administration API and of the admin
service API; developers with a local database.

## Required action

- Operators: review each install and update in the new review and supply its
  fingerprint and required settings; replace `--host-port-confirmation` with
  `--confirmation`. For OpenConditions, install or update to `0.10.0` from the store as
  described above. Change
  `OPENMAPX_EXTENSIONS_SUBNET` only when `10.231.0.0/24` collides with a
  network the host uses; the next configuration apply recreates the network
  and its containers. A community repository placed by hand is no longer
  loaded: install it through an extension.
- Extension and service authors: remove `communityNetworkAccess` from every
  manifest and request what the service needs under `requests`; request a
  database role instead of asking operators to create one, and add `postgis`
  to `requests.platformServices` with it. Read the database connection string
  from `/run/secrets/<connectionKey>`. A host that runs community services must
  compare `missingGrants(manifest, approved)` with its approvals, because
  validation alone no longer refuses host privileges.
- API client maintainers: send `confirmation` (and `settings`) instead of
  `hostPortConfirmation`, use `POST /api/admin/extensions/:id/update`, read
  `grants` instead of `requiresBuiltIn`, send an `Idempotency-Key` with
  settings changes, and handle the new codes and the `health` field.
- Developers: recreate local development databases; a database created before
  the regenerated baseline cannot be migrated.
