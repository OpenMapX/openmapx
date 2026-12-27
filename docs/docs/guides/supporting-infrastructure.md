---
title: Maintain PostgreSQL, Valkey and Traefik
description: Check persistent data, rotate database and cache credentials and diagnose HTTPS problems.
---

# Maintain PostgreSQL, Valkey and Traefik

The default [installation](../install/getting-started.md) includes PostgreSQL with PostGIS, the Redis-compatible Valkey cache and the Traefik reverse proxy. Use **Admin → System → Services** to inspect them. Run host commands from the instance directory as the deployment account.

## PostgreSQL and PostGIS {/* #postgis--the-database */}

The `postgis` service stores accounts, settings, saved places, audit records, imported place data and transit operation records in `openmapx-pgdata`. The default host endpoint is `127.0.0.1:5432`, configurable with `POSTGIS_HOST_PORT`. Managed Dawarich and Nominatim use separate databases.

[Back up](../administration/backup-and-restore.md) the database and preserve host secrets before maintenance. OpenMapX streams a logical PostgreSQL dump. Restoring it requires a compatible database server. An earlier application version may be incompatible after schema migrations. Before changing the pinned image, verify architecture, existing-volume compatibility and restore on an isolated host.

### Rotate the database password {/* #the-password */}

`POSTGRES_PASSWORD` belongs to the PostgreSQL superuser. The API and Data Manager have [separate database roles](../install/configuration.md#database-roles), as does [Martin](./map-tiles.md#martin-overlays). Use a different `NOMINATIM_DB_PASSWORD` for [Nominatim](./geocoders.md#nominatim).

1. Schedule database downtime. Generate a value with `openssl rand -hex 32`. Store it privately and change `POSTGRES_PASSWORD` in `infra/docker/.env`.
2. Run `openmapx services start postgis` to apply it to the existing database. The startup script synchronizes the configured passwords before the service passes its health check.
3. Check `openmapx services status postgis` and the API's database connection. Preserve the new secret with your recovery materials. If shutdown is slow, inspect the logs before intervening.

### Sizing and tuning

`POSTGIS_MEMORY` defaults to `2g`. Measure imports and spatial queries separately. The startup script derives memory settings from the container limit. `POSTGIS_SHARED_BUFFERS` overrides the buffer pool and `POSTGIS_WORK_MEM` controls per-operation memory before spilling to disk. Several sorts or hashes can run concurrently.

Larger `POSTGIS_MAX_WAL_SIZE` and `POSTGIS_CHECKPOINT_TIMEOUT` can reduce repeated writes at the cost of more disk usage and recovery work. Apply changes with `openmapx services start postgis` during maintenance.

## Valkey {/* #valkey--the-cache */}

OpenMapX runs two Valkey services. **Volume backups exclude both.** Keep both running and avoid flushing either database.

- `redis` stores cached results in `openmapx-redisdata`. It can evict expiring results when memory is tight, which increases provider requests. Inspect individual namespaces in **Admin → System → Cache**.
- `redis-control` stores provider quotas, cooldowns, leases, request limits and duplicate-request protection in `openmapx-redis-control-data`. It refuses new writes at capacity to preserve active limits. If requests fail because this store is full, increase its memory limit. Clearing the cache will not help.

By default the containers share a 512 MiB budget, with 448 MiB for cache and 64 MiB for coordination. Each service reserves a quarter of its own limit for overhead. Set `SERVICE_REDIS_OPENMAPX_MEMORY_MIB` or `SERVICE_REDIS_CONTROL_OPENMAPX_MEMORY_MIB` as described under [resource limits](../install/managing-services.md). Apply the change with `openmapx services update redis --no-deps` or `openmapx services update redis-control --no-deps`.

`openmapx compose render` creates `infra/docker/secrets/redis-password` and `redis-acl.conf`. Even loopback connections on ports 6379 and 6380 require authentication. The [`openmapx cache` commands](../developer/cli-reference.md#cache) sign in with this file. Keep authentication enabled. To check for `PONG` without printing the password, run the container's health probe on the host.

```bash
docker compose --env-file infra/docker/.env \
  -f infra/docker/state/host/configuration/current/docker-compose.generated.yml \
  exec -T redis sh -c 'REDISCLI_AUTH="$(cat /run/secrets/redis-password)" exec redis-cli ping'
```

### Rotate the cache password

First stop every extension using this credential. Stop the remaining clients and rotate the password. Stop the procedure if any step fails.

```bash
openmapx services stop api data-manager
openmapx compose rotate-redis-password --confirm-clients-stopped
```

If rotation reports a failure writing the access-control file after committing the password, keep clients stopped. Repair the reported file integrity problem and run `openmapx compose render` to reconcile the files. Do not generate another password manually.

Recreate both Valkey services, verify their health and then start the clients, including any affected extensions.

```bash
openmapx services update redis redis-control --no-deps
openmapx services status redis
openmapx services status redis-control
```

```bash
openmapx services start api data-manager
```

## Traefik {/* #traefik--the-reverse-proxy */}

Bundled Traefik uses file-based routes and has no Docker socket. It redirects HTTP to HTTPS, handles certificates and stores ACME state in the backup-enabled `openmapx-traefik-acme` volume. If using an [external proxy](../install/managing-services.md#behind-an-existing-reverse-proxy), preserve the internal API deny rule and support encoded place and stop IDs.

### Diagnose certificate errors

Check the effective `DOMAIN` and `ACME_EMAIL`, including values managed in **System → Deployment**. Verify DNS points to this host, including any IPv6 record. TCP 80 must reach Traefik for the certificate challenge. TCP 443 serves HTTPS and UDP 443 enables HTTP/3. Check `openmapx services logs traefik` for port conflicts and challenge failures before retrying. Repeated attempts can hit certificate authority limits.

### Check the routes

The public origin sends `/api/` and `/health` to the API while denying `/api/internal/`. It routes `/.well-known/` separately and serves `/tiles/` or `/martin/` when selected. The web app handles other paths. [Managed Dawarich](./dawarich.md) uses its own hostname. Community services receive no automatic public route.

Use [service file overrides](../install/managing-services.md#service-file-overrides) for changes. Rendering replaces generated routes and dynamic files under `infra/docker/state/host/traefik/dynamic/`. Traefik watches that directory. It reads the static `traefik.yml` on startup.

The default deployment is public. For staging with basic authentication, prepare both overrides under `infra/docker/overrides/services/traefik/config/` before exposing the site.

1. Copy the release's `services/traefik/config/dynamic/auth.yml.example` to `dynamic/auth.yml` in the override directory. Supply your own password hash and set file mode `0600`.
2. Copy the matching `services/traefik/config/traefik.yml` to the override directory and append `basic-auth@file` to the existing HTTPS middleware list. Keep the existing entries. Ensure only the owner can write the files and directories.
3. Run `openmapx services start traefik` and verify in a private browser window that unauthenticated visitors receive a prompt.
