# Managed Dawarich timeline

This operator runbook complements the published
[Dawarich setup guide](../docs/guides/dawarich.md). Use that guide for provisioning,
user API-key connection, tracking clients, and the day viewer. This file records
maintenance and release checks for the managed bundle; it is not evidence that
a particular deployment passed them.

The current manifests select Dawarich 1.25.0 for app and worker, dedicated
PostgreSQL 18/PostGIS 3.7, and dedicated Redis 8.12. Their combined memory ceilings
are 8.5 GiB before OpenMapX and host overhead. App, worker, and data images are
digest pinned. Database and Redis have no host-published ports.

## Before enabling

Provide working public HTTPS origins for OpenMapX and `timeline.<DOMAIN>`, correct proxy routing, enough import and storage capacity, and a protected off-host recovery plan. Review Dawarich's default `STORE_GEODATA=true` and its reverse-geocoder disclosures before onboarding.

The dedicated PostGIS database (PostgreSQL 18 / PostGIS 3.7) mounts its named
volume at `/var/lib/postgresql`, which holds the image's `PGDATA`
(`/var/lib/postgresql/18/docker`). It stays on PostgreSQL 18, one major behind the
platform database, until Dawarich supports PostgreSQL 19. Prove restore
behavior on a disposable instance before relying on it for retained data.

## Configure and verify the bundle

Follow [Deploy managed Dawarich](../docs/guides/dawarich.md#deploying-managed-dawarich) on the host. Check for an existing sign-in client before registering one. Keep the matching database, Rails and OIDC values in the private `infra/docker/.env`. The app and worker read mounted files. Never put secrets in container environment overrides, command arguments or guessed files under `infra/docker/secrets/`.

Expected OIDC values:

```text
Issuer:       https://<DOMAIN>/api/auth
Redirect URI: https://timeline.<DOMAIN>/users/auth/openid_connect/callback
Flow:         Authorization Code with S256 PKCE
Scopes:       openid profile email
```

Inspect the rendered router. Check the exact callback, with no `/dawarich-app` prefix, and confirm neither data service has a `ports` entry. Verify all four services and the public OIDC flow before connecting users.

[Rotate the sign-in secret](../docs/guides/dawarich.md#rotate-the-sign-in-secret) only for deliberate rotation or recovery. The previous secret stops working immediately. Apply both copies together, then verify sign-in. If the new secret is lost, rotate again with the same client ID. For a database or Rails secret conflict, stop the entire bundle and recover the matching values together.

## Authentication and the user API key

OIDC gives browser sign-in, not single logout or API authorization. Retain a
verified local administrator until signed-out SSO, existing-session SSO, and
explicit same-email account linking work. Sign out of both apps on shared devices.

Every user copies their own key from Dawarich `/users/edit` into OpenMapX's
personal timeline connection. The server encrypts the key and uses it as a Bearer
token for supported read-only calls. Tracking/import writes go directly to
Dawarich. See the upstream [OIDC guide](https://dawarich.app/docs/self-hosting/configuration/oidc-authentication/)
and [API introduction](https://dawarich.app/docs/api/dawarich-api/).

## Health and logs

| Service            | Manifest health probe                           |
| ------------------ | ----------------------------------------------- |
| `dawarich-postgis` | `pg_isready -U postgres -d dawarich_production` |
| `dawarich-redis`   | `redis-cli --raw incr ping`                     |
| `dawarich-app`     | `GET /api/v1/health` on internal port 3000      |
| `dawarich-sidekiq` | `pgrep -f sidekiq`                              |

```bash
pnpm openmapx services status
pnpm openmapx services logs dawarich-app --tail 200
pnpm openmapx services logs dawarich-sidekiq --tail 200
```

The stock web entrypoint waits for PostgreSQL, applies schema/data migrations
and seeds, then starts Puma. Worker startup follows the healthy app. Health
probes alone do not establish a successful OIDC flow, working API key, import,
or backup restore.

OpenMapX connects to the managed API only at `http://openmapx-dawarich-app:3000`. User links use the public HTTPS origin. Managed availability requires all four services to be selected, running and healthy, a matching sign-in client and reachable app health. The API caches the non-user health check for at most 15 seconds. Disabling the service preserves connections.

## Aggregate monitoring

The internal metrics `personal_timeline_requests_total` and
`personal_timeline_request_duration_ms` use bounded mode/operation/outcome labels.
Do not add account IDs, hostnames, dates, time zones, places, tracks, coordinates,
or upstream messages. Establish representative operational baselines before
choosing alert thresholds or an SLO. Check external proxy and log collectors as
well as application logs.

## Persistence and backups

| Named volume key               | Purpose                                          | Backup mode |
| ------------------------------ | ------------------------------------------------ | ----------- |
| `openmapx-dawarich-db-data`    | Dedicated database; verify actual `PGDATA` mount | `pg_dump`   |
| `openmapx-dawarich-public`     | App public/static files                          | tar         |
| `openmapx-dawarich-watched`    | Watched import directory                         | tar         |
| `openmapx-dawarich-storage`    | Active Storage attachments and imports           | tar         |
| `openmapx-dawarich-redis-data` | Transient jobs/cache                             | excluded    |

A PostgreSQL logical dump can succeed even if live database storage is mounted
incorrectly; prove persistence and restore separately. Retain OpenMapX OAuth and
connection state, vault encryption keys, generated secrets, deployment environment,
and required erasure-journal state through the protected recovery policy. Exclude
private subject-export artifacts from backups.

```bash
pnpm openmapx backup create --name dawarich-pre-upgrade
pnpm openmapx backup list
```

Use matching recorded Dawarich/PostGIS versions for a restore rehearsal. Stop
all writers. The following restore overwrites both app files and database:

```bash
pnpm openmapx services stop dawarich-sidekiq dawarich-app
pnpm openmapx backup restore dawarich-pre-upgrade \
  --services dawarich-app dawarich-postgis --stop-running --yes
pnpm openmapx services start dawarich-app dawarich-sidekiq
```

The database container must exist for the restore workflow to start it and replay
the dump. On a new host, restore the matching host configuration
first. Follow [Backup and restore](../docs/administration/backup-and-restore.md)
for retention, version/provenance checks, and isolation. Verify all four services,
sign-in, and a known synthetic point/import after restoring. Do not use real
location data for release drills.

## Image and architecture release check

Read exact image references from the four `services/dawarich-*/service.json`
files. The app and worker must share a reviewed digest. PostGIS provenance is recorded in
`services/dawarich-postgis/image-provenance.json`; do not treat its old inspection date as
fresh runtime evidence.

Before changing image pins, inspect the candidate indexes:

```bash
docker buildx imagetools inspect freikin/dawarich:1.25.0
docker buildx imagetools inspect ghcr.io/baosystems/postgis:18-3.7
docker buildx imagetools inspect redis:8.12-alpine
```

These inspect mutable tags, while the managed manifests run pinned digests.
Review any difference rather than silently adopting tag bytes. Require native
linux/amd64 and linux/arm64 support, working stock web/Sidekiq entrypoints,
native PostgreSQL/PostGIS startup, complete migrations, persistence, privacy
exports, and a same-version synthetic restore. Do not substitute another image
or force emulation to bypass a failed check. Bao Systems' rebuilds have no support
guarantee; see its [repository](https://github.com/baosystems/docker-postgis).

## Release acceptance

Use synthetic data, two real public HTTPS origins, trusted certificates, exact
Traefik routing, private data services, and sufficient host memory. Record the
commit, pinned images, environment, and evidence for:

1. Exactly one sign-in client matches the app and worker. Reapplying the host configuration preserves the credentials.
2. Signed-out and existing-session SSO complete with PKCE and the exact callback;
   same-email linking requires its explicit challenge.
3. A synthetic daylight-saving transition day renders summary, visits, journeys,
   bounds, and geometry after copying the key from `/users/edit`.
4. Browser caches/storage, application and proxy logs, audit events, and metrics
   contain no credential or synthetic history marker, dates, or coordinates.
   The browser never calls the Dawarich API directly.
5. Disable/re-enable preserves the connection without repasting the key.
6. Container recreation preserves the live database on the intended volume, and
   an empty-volume restore recovers account/history, app files, and OpenMapX
   OAuth/connection state using preserved recovery keys and ACME state.

A local trusted-CA or tunnel exercise does not replace public DNS/TLS acceptance.
The bilingual privacy/legal text also requires human/project-owner approval.
Stop release on missing acceptance, unsupported image drift, automatic same-email
linking, secret/history leakage, persistence or restore loss, or failed legal
checks. These are release conditions, not claims of checks run by editing docs.

## Upgrades

Do not change the bundle to `latest`. Read the target release notes and
[Dawarich updating guide](https://dawarich.app/docs/self-hosting/updating/), then:

1. Let active worker jobs finish and create a protected off-host backup.
2. Verify candidate images and native architectures.
3. Rehearse migration, OIDC, API compatibility, persistence, privacy exports,
   and restore on disposable synthetic data.
4. Update app/worker pins together and verify restore and privacy exports.
5. Apply in a maintenance window and verify logs, health, sign-in, and a day read.

The current compatibility baseline is
[Dawarich 1.25.0](https://github.com/Freika/dawarich/releases/tag/1.25.0).

### From 1.19.0 to 1.25.0

Create a backup that includes `dawarich-app` and `dawarich-postgis` first, and let running imports finish. The first start runs database migrations that cannot be rolled back. If a long transaction keeps the points table locked, the app stops with an error instead of starting. Stop the worker and start the app again. The migrations are safe to repeat.

Background jobs then run in the worker. One permanently deletes points saved without a location. Two others check imports without speed data and link points to their country, which is slow on a large history. To defer those two, set `SERVICE_DAWARICH_APP_SKIP_POINT_DIMENSION_BACKFILL=1` in `infra/docker/.env` before updating. Start them later from the Rails console with `DataMigrations::BackfillMissingVelocitiesJob.perform_later` and `DataMigrations::LinkCountryNamesJob.perform_later`.

Redis 8.12 rewrites its data in a format Redis 8.10 cannot read. If you return to the previous bundle, restore the database and app volumes from the backup and delete the `openmapx-dawarich-redis-data` volume, which holds only queued jobs and cache.

### Restore a database backup from PostGIS 3.6

PostGIS 3.7 no longer includes the TIGER geocoder, which the PostGIS 3.6 image installed into new databases. Dawarich does not use it. The app removes it from the live database at its next start, so new backups restore normally. A database backup taken before that still names the extension, and restoring it into PostGIS 3.7 fails with `extension "postgis_tiger_geocoder" is not available`. The live database stays in place when that happens. Create a new backup after the update and keep an older one only while you may return to the previous bundle.

To load an older dump into PostGIS 3.7 anyway, leave the geocoder's entries out. Copy the decrypted dump into the database container and restore it into an empty database:

```bash
pg_restore --list dawarich.dump | grep -vi tiger > contents.txt
pg_restore -U postgres -d <empty-database> --single-transaction --exit-on-error \
  --use-list contents.txt dawarich.dump
```

### From 1.15.3 to 1.19.0

Dawarich 1.18 and 1.19 ask for a database backup before updating, because the
first start runs migrations that cannot be rolled back and then long background
jobs: Areas become Places, tracks from the last 12 months are repaired, flight
months and digests are recalculated, and visits are detected again across each
user's whole history. Keep the worker running until those jobs finish. On a small
server, `SERVICE_DAWARICH_APP_SKIP_VISITS_FLEET_REDETECT=1` in `infra/docker/.env`
defers the full-history visit detection, which a user can start later from Visits → Re-run detection on full history.

The bundle keeps its separate Sidekiq worker. Dawarich 1.17 can run jobs inside
the web process, but only when `SIDEKIQ_EMBEDDED=true`, which the managed app
does not set, so jobs never run twice. Redis 8 reads the data Redis 7.4 saved,
so queued jobs survive the update.

For [privacy requests](../docs/administration/data-subject-requests.md#operator-held-sources), verify the account and use Dawarich’s own export. Check [retained backups](../docs/administration/backup-and-restore.md#manual-backup-export-for-a-privacy-request) separately in an isolated environment.

The same update moves the four Dawarich containers off the `openmapx` network
(see [Network isolation](#network-isolation-and-user-supplied-urls)). Compose
recreates them and adds Traefik and the API to the ingress network; volumes
are untouched. If you added your own service that calls `dawarich-app` or the
Dawarich database by name over `openmapx`, it can no longer reach them.

## Network isolation and user-supplied URLs

Dawarich fetches several URLs its users choose. Since 1.18 the worker sends
geofence arrival and departure events to each user's webhook. The worker also
runs the Immich and PhotoPrism imports, and the web app proxies their photo
thumbnails. The managed app runs with `SELF_HOSTED=true`. Dawarich then accepts
private addresses and Docker service names and blocks only cloud-metadata,
multicast and reserved ranges.

The managed containers therefore never join the shared `openmapx` network.
They use two private networks:

| Network                             | Members                                           | Why                                          |
| ----------------------------------- | ------------------------------------------------- | -------------------------------------------- |
| `openmapx-private-dawarich`         | app, worker, `dawarich-postgis`, `dawarich-redis` | The bundle's own traffic and internet access |
| `openmapx-private-dawarich-ingress` | app, `traefik`, `api`                             | Public routing and OpenMapX's timeline reads |

So a Dawarich user cannot point a webhook or photo URL at OpenMapX's database,
Redis, data manager, ops agent or other platform services. Those names don't
resolve from the Dawarich containers, and Docker drops traffic to their
addresses. Outbound internet access is unchanged.

Two kinds of reach remain:

- **Inside the bundle.** A webhook can target the bundle's own Postgres, Redis
  or web app. Postgres requires the bundle's password. Redis drops connections
  that look like HTTP, and the web app checks each request's credentials.
- **From the web app to Traefik and the API.** Traefik serves only its public
  entrypoints. On the API, the thumbnail proxy could fetch an unauthenticated
  route and show its body to the user. Besides the public API, that means the
  `/api/internal/metrics` counters, which contain no personal data.

If you replace the bundled proxy with your own (`OPENMAPX_PROXY_NETWORK`), the
web app also joins that proxy's network. Keep that network free of services
you would not expose to Dawarich users.

## Disable and purge

Stop before removing the root from the rendered stack:

```bash
pnpm openmapx services stop \
  dawarich-sidekiq dawarich-app dawarich-redis dawarich-postgis
pnpm openmapx services disable dawarich-app
pnpm openmapx compose render
pnpm openmapx services selected
```

Remove any separately selected Dawarich roots too. This preserves volumes,
OAuth client, and connection records. Re-enabling requires normal configuration
and health checks; disabling does not revoke existing Dawarich browser sessions.

Purge is destructive. Verify a backup and explicitly confirm the deployment and
exact volumes to delete. Inspect actual container/volume metadata before
removing the selection; resolve Compose project prefixes and match only the five
Dawarich volume keys above. Avoid wildcards and `compose down --volumes --yes`.
Never delete platform PostGIS/Redis or Traefik ACME volumes as part of this purge.
Connection records and the OAuth client need separate confirmed retirement.
