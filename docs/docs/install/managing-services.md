---
title: Manage services
description: Choose services, apply configuration changes, check containers and use an existing Traefik proxy.
---

# Manage services

A **service** runs a container, such as a local router. An **integration** makes that service available to the map. To change where a route or search goes, check the [provider settings](../administration/integrations-administration.md) as well as the service.

Open **Admin → System → Services** on a self-hosted instance. Search by name, ID or capability and inspect **Overview** for health, memory use, data mounts and exposed ports. The panel reads the [host timer’s status report](../administration/monitoring.md#set-up-the-watchdog-timer). It shows services and their settings but does not start, stop or reconfigure them. Run those actions with the host CLI in the instance directory, as in the examples below.

## Service selection

Change the service selection on the host. **Admin → System → Deployment** shows the requested services (roots), everything they require (the effective selection) and where the selection came from. Compare it with the running containers.

```bash
openmapx services list --capability geocoder
openmapx services selected
openmapx services status
```

To add Photon, for example, check its [index and memory requirements](../guides/geocoders.md#photon) and configure its region **before first start**. Run these commands from the instance directory.

```bash
openmapx services enable photon
openmapx services selected
```

Enabling adds the root and its dependencies. Running containers stay unchanged until you apply the selection. Review the selection and [prepare any required data](./preparing-data.md) before starting a new service. Photon downloads its own index at startup. [Tachyon](../guides/geocoders.md#tachyon) needs its indexes before startup. The first download defaults to worldwide coverage.

```bash
openmapx services start photon
openmapx services logs photon --tail 100
```

After the index is ready, run `openmapx services start api` to apply the new selection to the API. This can briefly interrupt requests. Then [configure the geocoding integration](../guides/geocoders.md) and test a known address. To retire Photon, switch consumers to a working provider, stop it while it is still selected, then remove its root.

```bash
openmapx services stop photon
openmapx services disable photon
openmapx services selected
openmapx services start api
```

The last command renders the new selection and applies it to the API. Until then the API can still send requests to the stopped service.

Use the same commands for an extension’s optional services, including those that started by default. To leave one off during installation, use [`--skip-service` on both preview and install](../administration/community-extensions.md#browsing-and-installing).

A required dependency can remain selected after you remove its explicit root. A nonempty `OPENMAPX_ENABLED_SERVICES` overrides the saved selection and locks editing. It replaces the defaults, so include the core services too. The saved selection lives at `infra/docker/state/host/service-selection.json`.

### Presets

An action preset groups service IDs for a command. For example, `openmapx services restart --preset app` targets the API, web app and `well-known`. Check available groups with `openmapx services start --help`. An action preset does not save a new selection. An explicit `--services` or `--preset` on a Compose render can produce a different configuration for that run.

## Starting, stopping, and restarting

| Goal                           | Host command                       | Effect                                                                  |
| ------------------------------ | ---------------------------------- | ----------------------------------------------------------------------- |
| Apply a configuration change   | `openmapx services start photon`   | Renders, applies data links and starts the target with current settings |
| Restart an unchanged container | `openmapx services restart photon` | Keeps the existing image and environment                                |
| Download an image              | `openmapx compose pull photon`     | Leaves the running container unchanged                                  |
| Refresh an engine image        | `openmapx services update photon`  | Pulls and recreates the target, keeping application release pins        |
| Shut down the stack            | `openmapx compose down`            | Stops the web panel and removes containers, keeping volumes             |
| Start the selection            | `openmapx compose up`              | Renders and starts the enabled stack                                    |

Run image pulls and updates on the host. `services update` interrupts the named services. It starts dependencies without recreating them unless you pass `--no-deps` to skip starting them. An API migration can still start or replace dependencies. To change the application release or update Data Manager, [review the release in Admin and apply it on the host](./upgrading.md).

For [prepared artifacts](./preparing-data.md#building-prepared-artifacts), use an explicit build such as `openmapx services build osrm`. Preview the applied selection with `openmapx data update --preview`. The command `openmapx services build-all` can include unselected engines. [Valhalla](../guides/routing-engines.md#prepare-or-replace-a-managed-graph) has a separate graph activation command.

<span id="config" />

## Configuring a service

Set service options on the host. Open the service and choose **Configuration** to see each current value, where it comes from and the variable that sets it. Add that variable to `infra/docker/.env`, for example `SERVICE_VALHALLA_BUILD_ELEVATION=false`. A host value overrides the manifest default. [Configuration transfer](../administration/integrations-administration.md#portable-configuration-and-protected-credentials) excludes service settings. Review any import or rebuild requirements before changing engine settings.

Under **Credentials**, find the variable for each service secret. Run `chmod 600 infra/docker/.env` before putting service credentials in that file. Write each credential as a plain `NAME=value` line and never reference it from another variable because Compose could expand it into other services’ environments. OpenMapX refuses to render a file containing service secrets if other users can read it. The renderer mounts the value as a file and sets `<KEY>_FILE` for the service. Admin never displays the value. To rotate or remove a secret, replace or remove its variable and run `openmapx services update <id>`. This pulls the image and recreates the container even when only a mounted file changed. Keep a protected copy of any keys needed for recovery. Follow [Dawarich's instructions](../guides/dawarich.md) for shared secrets. Manage credentials owned by an extension in its settings. Check [transit feed credentials](./preparing-data.md#transit-schedule-sources) separately.

After changing ordinary service settings in `.env`, run `openmapx services start <id>` for affected services. A start leaves a running Data Manager in place, so for Data Manager run `openmapx services start data-manager` and then `openmapx system converge`, which replaces it with the new configuration. Include `api` if its environment or service selection changed. Verify **Overview**, **Logs** and an actual request. See [monitoring](../administration/monitoring.md) for persistent health failures.

### Operator settings and resource limits

Set optional limits from 16 to 1,048,576 MiB and 0.125 to 256 CPU cores for built-in services, for example `SERVICE_VALHALLA_OPENMAPX_MEMORY_MIB=8192`. Remove the variable to return to the limit stored in the database, if **Configuration** shows one with the database source, or otherwise to the manifest limit. Leave headroom for database caches, Java heaps and builds. [MOTIS](../administration/motis-operations-profiles.md) applies primary limits to both slots. Apply the full change and rerun capacity checks before syncing.

## Rendering the stack

From the instance directory, run `openmapx compose render` to write a configuration under `infra/docker/state/host/configuration/`. The `current` pointer selects the Compose file, service settings and hardlink plan. Never edit generated YAML. Rendering leaves running containers alone.

Run `openmapx system converge` to recreate running services that differ from the applied configuration. If data links fail after the configuration is committed, check `openmapx control status` and make sure Data Manager is running before retrying. Complete the link operation before starting consumers.

To start the whole selection, run `openmapx compose up` on the host. This can recreate containers whose configuration changed. Check `openmapx services status` afterwards. To stop the stack, use `openmapx compose down`. When uninstalling, verify a backup first. Run `openmapx compose down --volumes --yes` only if you intend to delete the database and other named volumes.

### Control record prune and interrupted shutdown

On a timeout or `recovery_required`, check `openmapx control status` before retrying. Docker can continue working after a command exits. An expired record or a disconnected browser does not prove that the effect stopped. [Check and resolve the original operation](./upgrading.md#operations-whose-outcome-is-unknown). Keep host clocks synchronized and at least 64 MiB free on the control-state filesystem. Unresolved records persist until recovery.

## Override a service file {/* #service-file-overrides */}

Release files are mounted from `infra/docker/state/host/service-files/<service>/<hash>/`. Look up the active hash in `configuration/current/service-files.json` under the same `host` directory.

For example, to customize Martin, copy the complete active `config/martin.yaml` into `infra/docker/overrides/services/martin/config/martin.yaml`. As the deployment user, create directories with `umask 022` and make the copy writable by you only (`chmod 644` for a public configuration file). Use regular single-link files without symlinks or group or other write access. Edit the copy, run `openmapx services update martin` and check `openmapx check`. Remove the override and apply again to return to the release version.

An override replaces the entire file. When **System → Health** warns that the release changed the underlying file, compare and update your override. Saving changed bytes records your review. Unrecognized paths are ignored except for additional YAML or TOML in Traefik's dynamic directory. Never override `generated-routes.yml`. For writable copies such as Valhalla's `valhalla.json`, override the initial file. Local edits to the running copy can be overwritten when the initial file changes.

After applying an override, take and verify an [instance backup](../administration/backup-and-restore.md#what-gets-backed-up). A pending edit, a missing override or a live Traefik rule that differs from the render can stop a backup. Check that the intended access rules still work.

## Check network exposure

Inspect **Overview** before starting a service. A proxy route exposes the service beneath your domain. A host port binds directly to the host. Check the actual bind address, especially for community services. A published non-loopback port can bypass the proxy. Move a conflicting port through the service's supported setting, for example `DATA_MANAGER_HOST_PORT=14000`.

### Behind an existing reverse proxy

These instructions require **Traefik with its Docker and file providers**. Set the existing Docker network, entrypoint and certificate resolver in `infra/docker/.env` before the first render.

```dotenv
OPENMAPX_PROXY_NETWORK=proxy
OPENMAPX_PROXY_ENTRYPOINT=https
OPENMAPX_PROXY_CERT_RESOLVER=myresolver
```

OpenMapX omits bundled Traefik and joins routed services to the specified network. Use `openmapx-<service-id>` for internal addresses so bare service names on a shared network cannot point at a different project.

Before exposing the app, copy [middlewares.yml](https://github.com/OpenMapX/openmapx/blob/main/services/traefik/config/dynamic/middlewares.yml) **from the matching release** to your Traefik file-provider directory. Verify that `internal-deny@file` loads and the external `/api/internal` route is denied. A missing middleware can disable its router and let the request fall through to the general API route. Enable HSTS at the entrypoint. Match the bundled [encoded character settings](https://github.com/OpenMapX/openmapx/blob/main/services/traefik/config/traefik.yml) if encoded slashes in place or transit IDs cause HTTP 400. Test opening a place and a stop after applying.

## PostgreSQL workload diagnostics

Use `pg_stat_activity` to distinguish `openmapx-api`, `openmapx-api-integrations`, `openmapx-api-extensions`, `openmapx-api-ambient-tiles` and `openmapx-data-manager`. Avoid sharing query text or connection URLs.

`POSTGIS_DIAGNOSTICS` and `POSTGIS_TRACK_IO_TIMING` default to `false` independently. Initialize with both disabled. Before opting in, verify recovery and [measure the cost on a disposable workload](../developer/ci-performance.md#replay-a-database-workload). Set the chosen flags and recreate PostGIS in a maintenance window. For statement diagnostics have a database administrator run `CREATE EXTENSION IF NOT EXISTS pg_stat_statements`. Check the settings, service health and an actual query. Read counters through `pg_stat_statements(false)` without resetting production statistics. To revert, restore the previous flags and recreate the container.

## Move prepared data between instances

[Export and import a build](./preparing-data.md#building-on-another-host) on the hosts. Keep consumers stopped through publication and linking.
