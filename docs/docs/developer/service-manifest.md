---
title: "Write a service manifest"
description: "Describe a container, request access, connect a capability and verify service settings."
---

# Write a service manifest

Define a service when a feature needs its own process. For code running inside the API, use an [integration](./integration-system.md). The [service schema](https://github.com/OpenMapX/openmapx/blob/main/packages/extension-contracts/src/service.ts) defines fields and types. The [service policy](https://github.com/OpenMapX/openmapx/blob/main/packages/extension-contracts/src/service-policy.ts) applies restrictions based on where the host loaded the file.

## Where it lives

- A built-in lives in `services/<id>/service.json`. See the [complete Valhalla example](https://github.com/OpenMapX/openmapx/blob/main/services/valhalla/service.json). Add new services to `RELEASE_BUILT_IN_SERVICE_IDS` and the embedded manifest list in `packages/core/src/services/embedded-built-in-services.bundle.ts`. Run `pnpm generate:service-files` and review the result. A release embeds the manifests and their service files with the CLI.
- An [external extension](./building-an-external-extension.md) references a repository and service. Start with the engine scaffold. The host records validated manifest hashes when it installs the repository. A service whose bytes or recorded owner do not match cannot be rendered. Set [optional service defaults](./building-an-external-extension.md#release-recipe-with-a-computed-hash) on the service entry in `extension.json`. A dependency can still select a service that would otherwise stay off.

Run these in a checkout to list validated services and inspect a parsed manifest.

```bash
pnpm openmapx services list
pnpm openmapx services get valhalla
```

## Identity

Each manifest needs `id`, `name`, `version`, `quality` and `container`. Match the directory name with a lowercase ID of at most 48 characters made of letters, digits and single separating hyphens. The `openmapx-` prefix is reserved for network names. Avoid existing built-in or extension IDs. Retained data keeps its publisher association after removal.

Built-ins use `quality: "built-in"`. Reserve each new built-in service ID in `packages/extension-contracts/src/identifiers.ts`. The `openmapx-` prefix belongs to network names, so service IDs cannot start with it. Community services use `quality: "community"`, a semantic version and a `major.minor` `platform` requirement. The host checks provenance independently. Include a short description, code licence, homepage, documentation link and `ui.category` where they help an operator evaluate the service.

## `container`

Set `image` to the lowercase repository name and `tag` to the image tag. Pin `digest` to the OCI manifest digest (`sha256:` followed by 64 lowercase hex characters). A digest is mandatory for installed community services. The host pulls their images without registry credentials, so they must be publicly accessible. Compose uses `pull_policy: never` after the CLI fetches the images.

- Set `command`, `entrypoint`, `workingDir`, `user` and `environment` only where the image needs overrides. Community values preserve literal dollar signs. Never rely on deployment environment interpolation there.
- Use `dependsOn` for startup conditions (`service_started` or `service_healthy`). Set `stopGracePeriod` long enough for a clean shutdown.
- Define `healthcheck` with `type: "http"` and a local port and path, `tcp` and a port, or `exec` and a command. Include any required probe executable in the image. Choose `startPeriod`, `interval`, `timeout` and `retries` to tolerate normal initialization. This check also determines installation readiness.
- Built-in `buildCommand` hooks can prepare data before startup. Pin each helper image in `buildImages` with its image, tag and digest. Community manifests cannot declare these fields.

For the built-in geors service, changes under `services/geors/engine` reach installations only through a new image. Run **Regional geocoder** manually on the candidate revision to build and test it. Build the Linux amd64 image from `services/geors` at that revision, publish it under a new tag in `ghcr.io/openmapx/geors` and update both the tag and digest in `services/geors/service.json`. The pull request check verifies anonymous access and starts the pinned image without network access.

## Quality tiers

Community containers require a literal `memory` limit of at least 6 MiB, such as `"512m"`. They start with a 512-process limit, `no-new-privileges`, all Linux capabilities dropped and a dedicated network. Do not rely on these defaults to isolate code that receives elevated grants. Request the least access that allows the service to function.

### Grants and networks

An administrator reviews grants before install. Any host path, host network, privileged mode, GPU, device, logging driver or added capability expands access. A host network can also affect the API's trust in forwarding headers. Never pass the Docker socket or registry credentials to application services. `capAdd` permits individual allowlisted names only.

| Request                        | Access                                                                                                                                            |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `requests.hostPaths`           | Existing absolute paths mounted read-only or writable at a normalized target. Host authority paths and their parents and descendants are refused. |
| `requests.platformServices`    | The selected PostGIS or Overpass network. The latter also provides [ordered query endpoints](../guides/osm-data-queries.md#openconditions).       |
| `requests.reachableByPlatform` | The shared extensions network with the API, data-manager and other granted services.                                                              |
| `requests.peerServices`        | Other services of the extension on their peer network.                                                                                            |
| `consumes`                     | A read-only copy of each [platform data type](#storage) the service names, such as the OpenStreetMap extract.                                     |
| `requests.database.roles`      | Dedicated database logins, subject to the constraints below.                                                                                      |

Shared networks permit connections in both directions. Host networking cannot be combined with platform, reachability or peer grants. Test denied access as well as approved access. Review actual ports, grants and mounted paths in the [installation preview](../administration/community-extensions.md).

### Network names

Use `openmapx-<service-id>`, for example `http://openmapx-valhalla:8002`. Container addresses can change after recreation. Avoid collisions with aliases and IDs on all attached networks. The extensions subnet uses `OPENMAPX_EXTENSIONS_SUBNET`. Moving it can recreate every attached container. Keep durable state outside writable container layers.

A built-in can use `privateNetworks` with `platformNetwork: false` to leave the platform network. A bridge such as the API can join both. Keep workers on a private network without bridges when they need no platform access. See the [Dawarich deployment](../guides/dawarich.md) for a multi-container example.

### Database roles

Each entry of `requests.database.roles` asks the platform for a PostgreSQL login in the `openmapx` database:

| Field           | Meaning                                                                                                                                                                                          |
| :-------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`          | The login, `[a-z][a-z0-9_]{2,62}`. Not a reserved name (see below) and not a PostgreSQL keyword that only works quoted, such as `user`, or `none`.                                               |
| `privileges`    | Up to 16 of `create-schema:<schema>`, a schema the role creates and owns, and `use-schema:<schema>`, `extensions` or a schema another role of the same extension creates.                        |
| `connectionKey` | The Docker secret that carries the connection string; `DATABASE_URL` by default. Each role of a service needs its own, and it may not be a `configSchema` property, since the platform fills it. |

A schema name follows `[a-z][a-z0-9_]{0,62}`, and a `create-schema` target is neither reserved nor a keyword that only works quoted. Reserved for roles and schemas are `public`, `tiles`, `data_manager`, `drizzle`, `extensions`, `information_schema`, `postgres`, every name starting with `pg_`, `ext_` or `openmapx_`, and `osm_search`, `notable_places`, `overture_places`, `ambient_places` and `overture_embeddings`, each also with `__staging` or `__previous`.

Across an extension's services:

- at most 8 roles; a role two services request has the same privileges in both;
- each schema is created by one role only;
- a role creates at most 8 schemas and has at most 16 on its search path, `extensions` included;
- a service that requests a role also requests the platform service `postgis`, where `openmapx-postgis` resolves.

The host provisions each role during the install, through the PostGIS role helper, with a password it generates and keeps in its own state, never in the API database, a job or a log. The role logs in with at most 20 connections and has no superuser, database, role, replication or row-security bypass rights. Its search path is the schemas it creates, the schemas it uses, then `extensions`. It holds `CREATE` on the database only to create its own schemas: the database refuses any other schema name and refuses `CREATE EXTENSION` and `ALTER EXTENSION`, so use what `extensions` holds (PostGIS, `pg_trgm`, `fuzzystrmatch` and `btree_gist`). PostGIS revokes connect rights from `PUBLIC` on every database other than `openmapx` at each start, so the role connects only there. Names belong to the extension that first installed them: another extension that asks for one of its roles or schemas is refused before anything changes.

#### Data that must not go back in time {/* #after-a-restore */}

A restored database no longer holds what was denied, revoked or erased after its backup. If your service acts on such decisions, create this function in one of your schemas:

```sql
CREATE FUNCTION example.after_restore(backup text, taken_at timestamptz) RETURNS text
```

A restore calls it in the restored database, as the role that owns it and with only the system catalogs in its search path, before any service can connect. Have it stop whatever must wait for the operator and return what they have to do. The command prints that text. If the function raises an error, the restore fails and the live database stays in place. Restore tests call it too. Nothing calls it for other ways to restore, such as a volume snapshot, so let your service notice those itself.

A role an update stops requesting stays, with its schemas. Uninstalling keeps roles and schemas too, so a reinstall finds its data again.

## Capabilities and data flow

Declare abstract roles in `provides`, selection dependencies in `selectionDependencies` and file transfers in `consumes` and `produces`. Each serves a separate purpose. For example, an engine might provide routing, need the data-manager selected and consume an OSM extract.

### Providing a capability to the platform

The API consumes `osm-query` and data-manager consumes `road-conditions-feed`. Both use the first exposed port of each eligible provider.

#### OSM query engines

Declare `"provides": ["osm-query"]` and use `"ui": { "category": "osm-query" }` for the catalog. An enabled engine must be built in or have the approved `reachable-by-platform` grant, expose a port and avoid host networking. The platform calls `http://openmapx-<service-id>:<first-exposed-port>`. The capability does not grant extensions access to an engine.

Implement the Overpass protocol without redirects. Accept form-encoded `data` containing Overpass QL at `POST /api/interpreter`. Return Overpass JSON with an `elements` array and the requested tags, centres, members and geometry. Support the queries in `scripts/osm-query-corpus.json`. Serve Overpass status text at `GET /api/status` and return 503 while unavailable. An empty successful result or a runtime `remark` ends the query. Only regol-server identifies its 400 responses with `X-OSM-Query-Engine: regol-server` for the one permitted retry on local Overpass.

The platform orders all eligible providers using `osmQuery.primaryEngine`. No integration binding is needed. See [engine order and public requests](../guides/osm-data-queries.md#engine-order-and-public-requests).

#### Road conditions feeds

Data-manager consumes `road-conditions-feed`, the live speeds, closures and predicted profiles it folds into the routing graph's traffic. A community service provides it when:

- `provides` lists `road-conditions-feed`, as a name or as `{ "capability": "road-conditions-feed" }` (the install review and the platform read both forms alike);
- the service is enabled and its installation approved `reachable-by-platform` (`requests.reachableByPlatform: true`), so it joins `openmapx-extensions`, the network data-manager is on;
- it does not use host networking;
- `container.expose` lists a port: data-manager calls the first one, at `http://openmapx-<service-id>:<port>`. The platform builds that address from the service id and the port; the service cannot name another one.

The platform renders the providers into data-manager's `OPENMAPX_CAPABILITY_ENDPOINTS` at every apply of data-manager. When several enabled services provide the capability, data-manager reads the one whose service id sorts first and logs that several provide it; the install review of an extension that provides a capability another installed extension already provides warns about it.

**Token.** Data-manager sends a bearer token only when the extension gives it one, through an extension setting whose `config[]` entry targets the capability: `{ "capability": "road-conditions-feed" }`. Such an entry must be `secret` (usually also `generated`), may be the only entry that targets this capability, and is accepted only when a service of the same extension provides it. The platform delivers the value to data-manager as a Docker secret, `/run/secrets/capability-<32 hex digits>`, derived from the capability and the extension id. To make the service expect the same value, let the same entry also target the service's own secret field, for example `{ "component": "service:my-feed", "key": "FEED_TOKEN" }`. Without such an entry data-manager reads without a token.

**Documents.** Data Manager uses `GET` relative to the endpoint and treats each response as untrusted input.

| Path                        | Read by                                                        | Content                                                                                                                                                                                                                                       | Limits                                                                                                                                                                                           |
| :-------------------------- | :------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/segments/speed.csv`       | the live cycle (10 s timeout), the covered-ways refresh (30 s) | CSV with one row per measured interval, as described below                                                                                                                                                                                    | 32 MiB                                                                                                                                                                                           |
| `/segments/speed-ways.csv`  | the covered-ways refresh (30 s)                                | Optional CSV with a single column headed `way_id`. Include matched roads even when they have no current speed.                                                                                                                                | 5 MiB and 250,000 positive OSM way IDs, each a safe integer                                                                                                                                      |
| `/segments/conditions.json` | the live cycle, the covered-ways refresh                       | a JSON object with the fields `schema_version` (`2`), `complete` (`true`), `resolver_version` (string or null) and `conditions` (an array of rows). The planner also reads `scheduled_closures`                                               | 32 MiB; at most 10,000 rows, 1,000,000 objects and arrays and 2,000,000 object fields in the whole document; per row at most 1,000 spans, 10,000 points per span and 1,024 characters per string |
| `/segments/profiles.json`   | the predicted-speed bake (120 s), the covered-ways refresh     | a JSON array of `{ way_id, dir, free_flow_kph, constrained_kph, hourly }`: `way_id` a string of 1 to 20 digits, `dir` `"f"` or `"b"`, finite speeds, `hourly` at most 1,000 numbers or nulls (a profile with other than 168 hours is skipped) | 64 MiB; at most 65,536 profiles, 2,621,440 object fields, 4,096 distinct field names, 1,000,000 containers and 11,075,584 array values                                                           |

**Scheduled closures.** For `/segments/conditions.json?scheduled=1`, keep current effects in `conditions` and return upcoming closures separately in `scheduled_closures`. Include the effective validity, periods and exceptions in each upcoming closure’s `effect.validity`. If an active closure inherits its schedule, send it as `planning_validity` alongside the unchanged live effect. Both lists share the row limit. Send an empty list if no closures are scheduled. Without this field, the router can avoid known closures but reports an incomplete check. If the combined response fails, Data Manager requests the plain live feed. Only current effects can enter the live traffic layer.

**Measured stretches.** For `/segments/profiles.json?coverage=1`, send one profile per directed stretch. Supply 168 hourly speeds in local time starting at midnight on Sunday. Use `null` for missing hours. For a partial way, add `from_fraction`, `to_fraction` and `geometry`, a clipped line of 2 to 2,048 longitude and latitude pairs in travel order. Fractions increase from 0 to 1. Omit point readings and leave all three fields out for whole ways.

Data Manager traces each partial line on the serving graph. For each hour, the shortest measured stretch with data takes precedence where stretches overlap. Gaps use free flow. Data Manager adds the travel times to produce one weekly profile per directed edge. An unmatched stretch supplies no speed. Each successful bake replaces all previous predictions. Only an empty array withdraws all predictions. Data Manager retries unanswered traces once within the original time limit. The previous predictions stay in place if any traces remain unanswered, the read fails, time runs out or a nonempty snapshot matches no edges.

**Road lookup.** Data Manager combines the optional way IDs with ways from current speeds, profiles and conditions. If the inventory is unavailable or invalid, the other documents still supply ways. Send only IDs visible to the requesting token. An ID prepares an edge lookup and never supplies a speed.

When a live speed or incident refers to an unindexed way, Data Manager requests a refresh at most once an hour. It reads the verified way file for the current graph and rebuilds the shortcut index. Check `absentWays` in the `ways-to-edges: refreshed` log entry. These IDs were requested but missing from the graph. They won't trigger repeated refreshes while that index is current.

**Speed rows.** Use the header `way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape`. Fractions increase from 0 to 1 in travel order. Leave the last field empty for a whole way. For a partial link, supply its clipped geometry as longitude and latitude pairs separated by semicolons. For example, `700,f,30,,heavy,0.25,0.75,5.1225 52.12;5.1275 52.12` covers the middle half of way 700 in the forward direction. Omit readings from point counters.

The live cycle requests `/segments/speed.csv?coverage=1`. If you don't supply station counts, ignore `coverage` and return the standard CSV. If your server rejects the query with HTTP 400, 404 or 422, Data Manager tries the plain path once within the same timeout.

To supply station counts, append `speed_sites` to the header and one field to each row. For example, `700,f,30,,heavy,0,1,,nl-ndw-flow:1767225600000:1;2` gives the native source ID, the refresh time in Unix milliseconds and two response-local station numbers. Reuse a number for every interval supplied by that station in this response. Leave the field empty if the source cannot identify the stations. Never send provider station identifiers.

For speeds derived from travel times, insert `valid_until_ms` between `shape` and `speed_sites`. Give the earliest expiry of the contributing readings in Unix milliseconds. Leave this field empty on direct measurements. Data Manager skips expired rows and rows with at most 45 seconds left, then limits the graph write to the earliest remaining deadline.

Use one refresh time per response, lowercase letters and digits separated by single hyphens for the source ID, and positive station numbers of up to nine digits. Data Manager counts up to 128 sources, 128 characters per ID, 16,384 characters per field and 500,000 station references per response. Invalid or excess labels leave the speed available for routing and increase `unattributedRows` in the [coverage report](../administration/monitoring.md#which-speed-measurements-reached-the-graph).

Data Manager traces the shape against Valhalla and checks the way ID, direction and order of the matched points. It uses the matched endpoints to find the measured part of each directed edge. A shape can contain up to 2,048 points. Data Manager processes up to 350,000 shape points per response.

A verified speed for the whole edge takes precedence. Otherwise, Data Manager combines adjoining readings by adding their travel times. It rounds the ends of each measured stretch inward to the nearest 1/255 of the edge. Gaps stay unknown. Data Manager skips overlapping measurements and layouts that need more than three sections per edge, including gaps. Valhalla blends the measured speed with its fallback speed according to the measured fraction.

A read fails when the final answer is outside `2xx` (Data Manager never follows redirects), declares or sends more bytes than its limit, sends nothing for 15 seconds or exceeds its timeout, or does not have the shape above; the counts are checked on the text before it is parsed. The object fields of a conditions document use at most 4,096 distinct names, counted as written. At most two reads run at once. Data-manager's log names the capability and the providing service in each failure, and the live writer keeps the last good conditions for a few minutes. Without a provider, its traffic crons do not start.

### Selection dependencies

`selectionDependencies` lists service IDs that must be enabled with this service:

```json
{ "selectionDependencies": ["postgis", "redis"] }
```

The validator rejects duplicate IDs and self-reference. Service selection expands these dependencies transitively, also following `container.dependsOn`. An uninstalled dependency produces a warning; visited IDs prevent repeated expansion. This controls enabled selection. Use `container.dependsOn` separately for Compose startup ordering and health conditions.

## Storage

Use persistent named `volumes` for service state. A community volume must use `openmapx-<serviceId>-<suffix>`. Use `consumes` to request a prepared data type and target path. The producer's `produces` maps the type to a relative `sourceDir`. Mark missing inputs `required` if startup cannot proceed safely. Each type a community service consumes needs a `platform-data` grant and is mounted read-only. `motis-feed-proxy-config` holds provider credentials and is refused. Only built-ins may use `produces`. A community service keeps its own data in volumes and offers it over a network. A fixed `filename` requires exactly one input file.

Only built-ins may use `bindMounts`. Relative sources resolve from the service directory. Keep them within their approved roots. Use `@service:<slug>:<relative-path>` or `@infra:<relative-path>` for reviewed shared files. Never mount the Docker socket. External services use explicit host path grants.

## `exposure`

`container.expose` describes internal ports. `exposure.hostPorts` publishes a container port on a host port with optional `protocol` and `bindAddress`. Prefer `127.0.0.1` for local access. A non-loopback bind can expose the service outside the host.

Only built-ins can declare `exposure.proxy` routes on the platform origin. Enabling one requires an exposed port. Use a reviewed hostname, path prefix, middleware and priority. A configurable hostname must refer to a declared nonsecret string field. Each additional route needs exactly one of `path` and `pathPrefix`. Inspect the rendered Traefik routes before enabling public access.

## `configSchema`

Use an object schema with `UPPER_SNAKE` property names. Set a type, title, description and a safe default where appropriate. The form supports booleans, enums, strings, numbers, integers and URL input. Place mandatory keys in the root `required` array. An enabled service missing one returns `REQUIRED_SETTINGS_MISSING`. An empty default does not satisfy the requirement. The separate `envVars` field supplies documentation only.

A nonempty environment override wins over the saved value, then the schema default. For example, `SERVICE_VALHALLA_BUILD_ELEVATION` overrides `BUILD_ELEVATION` for Valhalla. A schema default leaves an existing container environment value intact. Render and apply the change before expecting the container to see it.

Mark credentials with `"x-openmapx-secret": true`. Unless an extension setting supplies the credential, operators set `SERVICE_<ID>_<KEY>` in a private `infra/docker/.env` file (mode `0600`). The renderer delivers it through a mounted file and `<KEY>_FILE`. Never put secrets in command arguments, health checks, labels, URLs or the deployment environment exposed to a community container. See [service configuration](../install/managing-services.md).

## `ownsSchema`

Declare a nonreserved PostgreSQL schema name only when the service manages its own migrations. This declaration grants no access. Create and migrate the schema idempotently at boot using the provisioned role. Coordinate concurrent workers, validate the schema version before serving and test upgrade, interruption, restore and rollback compatibility.

## Personal-data storage declarations

Built-in services must declare `subjectData`. Use `storesPersonalData: false`, `strategy: "not_personal"`, an empty `registrationIds` array and `operatorInstructions: null` only when the service stores none. Otherwise use real catalogue IDs with `collector` or bounded instructions with `operator_task`. Implement the corresponding export and erasure work. Run `pnpm check-subject-data`.

## Configuration generation ownership and outcomes

A deployment generation stores service settings, service secrets and platform settings needed to render the stack. The API reads integration settings from the database, vault and configured overrides. Compose passes through declared environment overrides without copying the resolved integration settings into the generation. Restoring those settings requires the database backup and its matching secrets key. The recovery kit's `configuration.json` alone cannot restore them.

The API owns the choice of which enabled service an integration uses. Changing a binding does not render a deployment or start a service. A [configuration transfer](../administration/integrations-administration.md#portable-configuration-and-protected-credentials) excludes service settings and secrets. The API validates the proposed integration values at preview and again when applying the transfer. It saves the selected rows, consumes the encrypted preview and records the audit event in one transaction. If an integration fails to load, its changes remain saved and the transfer reports that step as pending.

Use the configuration writer for host changes. Read the current revision before preparing a complete snapshot and submit it as `expectedCurrentRevisionId`. A stale revision must conflict. A committed pointer can coexist with failed follow-up or cleanup. After a lost reply, reconcile the original operation before deciding whether to retry. See [operation recovery](./build-artifacts-control.md).

Run `pnpm check-service-files`, `pnpm check-ops-authority` and the relevant renderer and validator tests. Check actual connectivity, resource limits, health, persistence and uninstall behavior on a disposable instance.
