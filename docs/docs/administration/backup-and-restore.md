---
title: Backup & restore
description: Create and inspect recovery snapshots, protect keys and erasure history, and restore service state.
sidebar_position: 7
---

# Backup & restore

Use `openmapx backup` in the instance directory, or
**System → Backups** with a full administrator account. You need the generated
Compose configuration, Docker access on the host or through the operations agent,
and enough disk for the selected volumes. OpenMapX also takes an instance
backup every day on its own; see [Scheduled backups](#scheduled-backups).

Backups contain personal data, credentials and service state. An instance
backup also holds a recovery kit with the secrets key and `infra/docker/.env`,
so a local backup is as sensitive as the host itself. Archives are compressed,
not automatically encrypted. Restrict access, encrypt off-host copies and test
recovery in an isolated deployment before depending on them.

## What gets backed up

Every service declares its volumes in its manifest, and each volume carries a
`backup` flag. The backup tooling walks the enabled services and snapshots only
the volumes flagged `backup: true`. Common built-in targets are:

- **`postgis`**: the PostgreSQL/PostGIS database. User
  accounts, saved places, vehicle and parking state, share payloads,
  Timeline connection metadata, the audit log, all admin and integration
  configuration, and imported place data live here. It is captured as a streamed
  `pg_dump` archive in PostgreSQL's compressed custom format while the database
  stays running.
- **`traefik`**: the reverse proxy's ACME state, i.e. the Let's Encrypt
  certificates Traefik obtained for your domain. Captured as a gzipped `tar`.

When managed Timeline services are enabled, the backup also includes
`dawarich-postgis`'s database and `dawarich-app`'s declared storage/public/watched
volumes. Community services can declare additional backup-enabled named volumes.
Inspect the resulting manifest instead of assuming the core services are
the complete inventory.

The database dump covers the whole database, including every `ext_<id>`
integration schema without an extra setting. An extension service's named volume
is captured only when its manifest marks it `backup: true`.

**Sign-in data keeps its tables but not its rows.** The dump leaves out
sessions, their assurance records, verification tokens, the OAuth access and
refresh tokens OpenMapX issued and its JWT signing keys. A backup therefore
holds no session or token that is valid on this instance, and **a restore of
the OpenMapX database signs every user out**, including the database restore of
`openmapx update revert`. The API issues a new signing key the first time one
is needed. The tokens of linked sign-in providers stay in the dump, encrypted
with `BETTER_AUTH_SECRET`; an instance backup's recovery kit holds that secret
in its copy of `.env`, so anyone who can read the whole backup can decrypt them.

### Instance backups and service backups

A backup of every backup-enabled service, which `openmapx backup create` without
`--services` and the daily scheduled backup take, is an **instance backup**.
Besides the database dumps and volume archives it holds:

- **The recovery kit** (`recovery-kit.tar`): `infra/docker/.env`,
  `secrets/secrets-key`, `secrets/erasure-journal-key`,
  `secrets/offline-package-principal-key`, the erasure journal
  `data/erasure/journal.jsonl`, the applied platform configuration and the
  instance id, plus, when the host has them, the service selection, the
  Transitous API keys and feed proxy file and the artifact transfer policy.
  Configuration generations are not in it.
- **The extension state** (`extension-state.tar.gz`): the operations agent's
  records of the installed extensions, the community repository records with
  their approved grants and checkouts, and the installed integrations' files
  and records. Role password files are not in it.

`openmapx backup restore` restores databases and volumes only; it does not
write the recovery kit or the extension state back. A backup of named services
(`--services`), such as the backup before an update, holds neither.

### How a backup runs

Database dumps stream while the database stays running. Services whose volumes
are archived stop **one at a time**: each is stopped, archived and started again
before the next one stops, under its own lease. When another operation holds a
service, the backup waits up to ten minutes for it. Plan for each service's
interruption. Separate services are captured in sequence; this is not a
transactionally consistent snapshot of the whole stack.

Before any service stops, a backup refuses to start, and leaves everything as it
was, when:

- the store already holds 512 backups (prune or delete backups first);
- the backups filesystem cannot be measured, or would keep less than its
  critical reserve after about 1.2 times the size of the newest backup of the
  same scope;
- a configuration maintenance holds the data-manager fence, or a restored
  database still waits for its erasures to be replayed;
- for an instance backup, a file of the recovery kit cannot be read or is not
  what the render writes, or an installed extension has an id or a version the
  backup format cannot record.

Each snapshot is stored under `infra/docker/backups/<name>/` with a
`manifest.json` in backup format 1. It records the applied release (its id,
manifest digest and registry digest, or `null` when the configuration pins none), the newest
migration the OpenMapX database had applied (`tag` and `when`, or `null` when
the snapshot holds no `postgis` dump; `tag` is `null` when neither the applied
release nor the API migration journal names that migration, for example after
an update that migrated the database and was then rolled back), service
versions and one entry per file in `components`: a `database` dump, a
`volume` archive, the `recovery-kit` or the `extension-state` (which lists the
installed extensions and their versions), each with its size and SHA-256
digest. It also records `scope`
(`"instance"` for a full backup or `"services"` for a service subset), `labels`
(a map of namespaced metadata tags, empty when none were attached), `expiresAt`
and the SHA-256 fingerprints of the secrets key and the erasure journal key,
never the keys themselves. Volume archives retain the resolved Docker volume
name; database dumps retain the database/user target. A release reads manifests
of the format it knows and refuses those of a newer one. On another host
or Compose project, verify that these targets match the deployment you intend to
restore. A recorded volume name is not an automatic migration to a newly named
volume.

### Rebuildable data the database dump leaves out

The `postgis` dump keeps every data set data-manager has published: the search
index, notable places, Overture places with their conflation links, conflation
state and OSM POI snapshot, and every published nearby-places generation. It
leaves out what data-manager rebuilds from those and never serves:

- unpublished builds and the copies a publication replaced: the
  `osm_search__staging`, `notable_places__staging` and
  `overture_places__staging` schemas, the same three with `__previous`, and in
  `overture_places` the `osm_pois__staging`, `osm_pois__previous` and
  `poi_conflation_link__previous` tables, together with
  `poi_conflation_proposal`, which exists only while conflation assigns links;
- nearby places' unfinished planet candidates, the `ambient_places.candidate_*`
  tables;
- the rows of Overture conflation's workspace (`poi_conflation_candidate`,
  `poi_conflation_component` and `poi_conflation_link_next` in
  `overture_places`) and of the embedding cache in `overture_embeddings`. Their
  tables are restored empty.

These parts are only a build's work in progress and can be large. The
unpublished and replaced schemas, the leftover tables and the proposal table
are left out entirely, not only their rows: a dump locks every table whose
definition it keeps until it ends, and a leftover it held would hold up the next
publication of that data set.

After a restore, nothing that was published needs rebuilding. Work that was in
progress when the backup was taken starts again:

- An Overture conflation that was running starts again from OSM extraction at
  its next attempt; the restored links stay in service until it publishes.
- A planet build of nearby places that was running is restored without its
  candidate. It cannot be resumed: **Resume planet build** refuses it and says
  to discard it. Use **Discard candidate**, then publish the planet snapshot
  again. See
  [Ambient places publication](../developer/ambient-places-publication.md).
- An interrupted search index, notable-places or Overture build is not in the
  backup at all; run it again.

### Backups during data publications

No publication makes API readers wait during a backup. Outside a backup,
publishing the OSM POI snapshot or the conflation links renames that table, so
its readers can wait up to a second per attempt (see
[the architecture](../developer/architecture.md)).
Publications of the search index, notable places and Overture places do wait
for a running backup. Each of these data sets has a `publication_fence` table
that only backups and publications use. `pg_dump` holds it from the moment it
locks its tables, in the first moments of the backup, until it ends, and a
publication locks it before it changes anything, waiting at most a second per
attempt. After about two minutes of retries the publication fails and leaves the
data set as it was last published.

So no publication changes a data set under a running backup, and a backup
always holds each data set as it was last published: complete, never empty and
never half replaced, and it can always be restored. A publication that commits
after the dump started but before the dump reached the fence, a window in the
first moments of a backup, makes the dump fail instead, because the publication
replaced the fence the dump then reads. Create the backup again. A backup that
starts while an Overture release, OSM POI snapshot or set of conflation links
is being published can also fail with "deadlock detected". That failure is
reported and leaves no archive; create the backup again. When the publication
is the side PostgreSQL stops instead, it retries like any other publication
that waited for a backup.

| Operation during a backup                                                                                                         | What happens                                                                                                                                                                                                                                                                | Retried                                                                                                                                                                                                                                                                                                                                                         |
| --------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Publishing a search index                                                                                                         | Fails after about two minutes. The build drops its staging schema; the published index stays searchable.                                                                                                                                                                    | Not automatically. Run `openmapx data search-index build <region>` again after the backup.                                                                                                                                                                                                                                                                      |
| Publishing notable places                                                                                                         | Fails after about two minutes; the published index stays searchable.                                                                                                                                                                                                        | At the next scheduled refresh (`NOTABLE_PLACES_REFRESH_CRON`, monthly by default), or when data-manager starts without a published index. Run `openmapx data notable-places build` to retry sooner.                                                                                                                                                             |
| Activating an Overture release                                                                                                    | Fails after about two minutes; the published release stays in service.                                                                                                                                                                                                      | With `OVERTURE_ENABLED`, the next scheduled sync (`OVERTURE_SYNC_CRON`, weekly by default) still finds the newer release and runs again; it rebuilds the staging schema. Run `openmapx data overture-sync` sooner.                                                                                                                                              |
| Publishing an OSM POI snapshot or the conflation links                                                                            | Fails after about two minutes; the published snapshot and links stay in service.                                                                                                                                                                                            | With `OVERTURE_ENABLED`, the conflation retry (`OVERTURE_CONFLATION_RETRY_CRON`, every 15 minutes by default, and once when data-manager starts) resumes the run from the phase it recorded. A failed OSM POI snapshot publication is still in that phase, so its retry extracts the POIs from the OSM file again, which takes as long as the first extraction. |
| Emptying the conflation workspace (starting to score, starting to assign, restarting a run, or cleaning up after a completed run) | Waits until the backup ends. The dump keeps the workspace tables' definitions and so holds them, and conflation waits for them without a time limit. No reader uses these tables.                                                                                           | Not needed                                                                                                                                                                                                                                                                                                                                                      |
| Publishing nearby places, regional, Germany or planet, including a planet candidate's final attach                                | Does not wait. Each generation is a new partition the backup does not read, and backups leave planet candidates out.                                                                                                                                                        | Not needed                                                                                                                                                                                                                                                                                                                                                      |
| Discarding a planet candidate                                                                                                     | Does not wait.                                                                                                                                                                                                                                                              | Not needed                                                                                                                                                                                                                                                                                                                                                      |
| Dropping retired nearby-places generations after a publication                                                                    | Waits up to about five seconds, then leaves the table; the publication itself succeeds. A drop in the first moments of a backup, before the dump has locked that table, makes the backup fail instead, because the dump no longer finds the table. Create the backup again. | By the next nearby-places publication.                                                                                                                                                                                                                                                                                                                          |
| Enabling, disabling or rolling back nearby places                                                                                 | Does not wait.                                                                                                                                                                                                                                                              | Not needed                                                                                                                                                                                                                                                                                                                                                      |

Long backups therefore delay data refreshes. Schedule backups so that they do
not overlap planned rebuilds, in particular an Overture conflation's OSM POI
extraction, or run a failed rebuild again afterwards.

A regional nearby-places build holds the conflation links and the OSM POI
snapshot while it reads them, for the build's duration only. Publishing either of them, or
activating an Overture release, during such a build waits for it and fails after
about two minutes; each is retried as the table above describes. A regional
build in turn refuses to publish when the search index or an Overture data set
was republished while it read, and leaves the last good generation live. It is
not retried automatically; publish it again.

## What gets skipped, and why

Region-derived indexes are excluded when their
manifests set `backup: false`, or they're bind-mounted data trees the tooling
never touches:

- Nominatim's geocoding database
- Elasticsearch (the Pelias backend)
- the Valhalla, MOTIS, Photon, TileServer, and Overpass data directories

Rebuild those indexes from retained source data using
[Preparing data](../install/preparing-data.md). Preserve operator-only sources,
transit manifests and configuration separately when they cannot be reacquired.
Named-volume backups do not capture arbitrary bind-mounted data.

Redis (Valkey) is not backed up: it holds only caches, such as the transit
registry snapshot and the merged extension catalog, which the services fill
again after a restore.

An instance backup holds the operations agent's extension state (see
[Instance backups and service backups](#instance-backups-and-service-backups)),
but `openmapx backup restore` does not write it back, and a backup of named
services does not hold it. A restored database can therefore name extensions
whose files are missing. Reinstall each at its recorded version to reattach the
data kept in the database.
A restore refuses an archive whose owning database roles are missing: reinstall
an extension that provisioned roles **before** restoring its data. There is no
automatic role reprovisioning or extension-scoped backup. Remote systems and
unflagged volumes are outside the backup.

:::caution[Save configuration and recovery material separately]

An instance backup's recovery kit holds `infra/docker/.env`, the key files and
the erasure journal as they were when the backup was taken, but it lies in the
same directory as the data it unlocks. A backup of named services holds no
recovery material at all, and no backup holds the configuration generations.
Protect recovery copies of the configuration actually used by your deployment,
including generated credentials and any external secret manager records.
`BETTER_AUTH_SECRET` protects authentication material;
`infra/docker/secrets/secrets-key` is required to decrypt vault credentials,
personal timeline credentials and secret settings such as the SMTP password.
A database archive alone cannot reconstruct these keys or a compatible host
setup.

Keep a copy of `secrets-key` with every off-host database backup, exactly as
the erasure journal key below; an instance backup carries one as
`secrets/secrets-key` in its `recovery-kit.tar`. Restore it to `infra/docker/secrets/secrets-key`
before the API starts against the restored database; a render never replaces an
existing key, and one generated afresh cannot open the restored values. The API
and the render accept only the 43 characters with no trailing newline, in a
file with one link, mode `0444` and the deployment's user as owner. As that
user, in the instance directory, replace any key a render already generated
(the read-only file cannot be copied over) and copy the backup byte for byte:

```sh
rm -f infra/docker/secrets/secrets-key
cp /path/to/backup/secrets-key infra/docker/secrets/secrets-key
chmod 0444 infra/docker/secrets/secrets-key
wc -c < infra/docker/secrets/secrets-key   # prints 43
```

The new file belongs to the user who runs `cp`, whoever owned the backup copy.
A stored secret the current key cannot open is marked as unreadable in the
admin settings.

When OpenConditions is installed, its secrets key is an extension setting
stored with the instance's settings in the platform database dump (encrypted
under `secrets-key`), so keeping `secrets-key` with the database backup
recovers it as well (see
[Community extensions](./community-extensions.md#example-openconditions)).

For erasure-safe restore, retain both
`infra/docker/data/erasure/journal.jsonl` and
`infra/docker/secrets/erasure-journal-key`. A restore replays the live
journal, not the copy in the backup's kit, so keep recovery copies current as
accounts are erased. Follow [User erasure operations](./user-erasure.md) for
permissions and journal handling.

:::

Copy snapshot directories and the required recovery material off the deployment
host. A copy on the same disk does not protect against disk loss. Verify the
copy's integrity, restrict access and apply the same retention policy off-host.
The local scheduler cannot remove copies in storage it does not control.

:::warning[Backups retain user data independently]
Ordinary synchronized content is not end-to-end encrypted. A database snapshot
contains the server-readable user fields and encrypted credentials that existed
when it was created. Deleting an account or individual row from the live
database does not rewrite existing snapshots.

Local backups are automatically removed after `RETENTION_BACKUP_DAYS` (30 by
default), or earlier by [count retention](#count-retention), and an expired
backup is refused even if its directory was copied back.
New snapshots also carry a portable `expiresAt` ceiling. Increasing retention
applies to new snapshots; it cannot make an old snapshot restorable again.
Before a UI-managed policy change, legacy manifests acquire their existing expiry
under the backup-store lock. A shorter policy lowers existing ceilings. If a later
configuration apply fails, the stricter expiry remains. When changing host-owned
environment values directly, run pruning under the old policy before increasing
it; the application cannot infer an earlier environment value after replacement.
Database restores replay the external pseudonymous erasure journal before they
finish, so an account deleted after the snapshot is deleted again. Restrict and
encrypt every local and off-host copy, and apply the same expiry to off-host
copies. The local scheduler cannot delete objects in storage it does not control. The
[user-data trust model](../developer/user-data-trust-model.md) describes the
boundaries in detail.
:::

## Personal data in backups

Extension tables referencing users are part of the dump like platform tables.

Backups are kept for up to `RETENTION_BACKUP_DAYS` and are used only to recover
from failure. They are not searched automatically for an access request, and no
per-person extraction runs from them. The privacy page and the export's
response report state this to the people whose data you hold, with the backup
retention the operations agent applies: `RETENTION_BACKUP_DAYS`, or the value
adopted under **Edit backup retention policy** when an administrator adopted
one. When the agent cannot be asked, they state the saved policy.

The operator handles a person's request for data held in backups manually.
Requests arrive through the published data-request contact, and the case keeps
a retained-backup source task that the operator resolves and records. Never
restore a backup into production to answer such a request.

### Manual backup export for a privacy request

Run these steps on the deployment host, in the instance directory unless a step
says otherwise. They restore one snapshot into a throwaway database that has no network, export the
person from it, and remove everything again. Never restore into production,
and never mount production secrets, the erasure journal or its key into the
scratch container. The export reaches the scratch database through a bind-mounted
Unix socket, which needs a Linux host running Docker Engine; Docker Desktop on
macOS or Windows cannot connect through such a socket.

1. **List the backups.** `openmapx backup list` prints each snapshot
   under `infra/docker/backups/` with its creation time.
2. **Pick a snapshot within retention and check it.** Choose a snapshot whose
   manifest `expiresAt` has not passed. Its `manifest.json` names each dump
   file (`postgis__<volume>.dump` for the OpenMapX database) with its size
   and `sha256`. Compare the digest before using the file:

   ```bash
   SNAPSHOT=infra/docker/backups/<name>
   sha256sum "$SNAPSHOT"/postgis__*.dump   # must equal the manifest sha256
   ```

3. **Start the scratch database.** Use the PostGIS image that production
   runs: read it from the running `openmapx-postgis` container rather than
   copying a digest from this page:

   ```bash
   POSTGIS_IMAGE=$(docker inspect --format '{{.Image}}' openmapx-postgis)
   SCRATCH=$(mktemp -d /srv/privacy-scratch.XXXXXX)   # mode 0700, yours only
   mkdir "$SCRATCH/socket"
   docker run -d --name openmapx-privacy-scratch --network none \
     -e POSTGRES_PASSWORD="$(openssl rand -hex 16)" \
     -v openmapx-privacy-scratch-data:/var/lib/postgresql \
     -v "$PWD/$SNAPSHOT":/snapshot:ro \
     -v "$SCRATCH/socket":/var/run/postgresql \
     "$POSTGIS_IMAGE"
   ```

   The image's entrypoint makes the socket directory world-writable, and local
   socket connections need no password. The scratch directory created by
   `mktemp -d` is what keeps the socket private, so do not loosen its mode.
   The password is only there because the entrypoint refuses to start without
   one; nothing uses it.

4. **Restore the dump into a fresh database.** The entrypoint first runs a
   temporary server that listens only on the socket, then restarts. Wait for
   the final server on the container's loopback address, which still exists
   with `--network none`. Then restore the OpenMapX dump into an empty
   database. A database created by the image already holds the PostGIS
   extension schemas that the dump creates again, and the restore would stop
   on them. The scratch restore gives every object to the superuser, so it
   needs none of the deployment's roles.

   ```bash
   until docker exec openmapx-privacy-scratch pg_isready -q -h 127.0.0.1 -U postgres; do sleep 2; done
   docker exec openmapx-privacy-scratch dropdb -U postgres --if-exists openmapx
   docker exec openmapx-privacy-scratch createdb -U postgres openmapx
   docker exec openmapx-privacy-scratch sh -c \
     'pg_restore --exit-on-error --no-owner --no-privileges -U postgres -d openmapx /snapshot/postgis__*.dump'
   ```

   Unlike `openmapx backup restore`, which restores each object as the
   role that owns it, this restore runs every role's check constraints and
   index expressions as the scratch database's superuser. Keep the container
   without network, secrets or other mounts, and remove it afterwards.

   A managed Dawarich timeline lives in the separate `dawarich-postgis__*`
   dump; check it the same way in its own scratch container if the person had
   a connected timeline.

5. **Export the person from the scratch database.** The script runs the same
   streaming export as the self-service download, against the scratch socket
   only, and writes the ZIP to a file. It needs no secrets: it never reads
   `DATABASE_URL` or the secrets key, and it does not contact the ops agent.

   The script is part of the OpenMapX source, not of the release images. Run
   this step from a source checkout at the tag of the release the instance
   runs, after `pnpm install --frozen-lockfile` (see
   [Development setup](../developer/development-setup.md)), never from the
   instance directory, and keep `SCRATCH` from step 3.

   The response report names the controller. The script reads each legal fact
   from its `LEGAL_*` environment variable when that is set, and otherwise
   from the `system_setting` table of the restored snapshot, which holds the
   facts as they were when the backup was taken. To report the current facts,
   pass them as plain values on the command line, copied from the legal
   settings in the administration area. Do not source the production
   environment or secrets files to get them. `RETENTION_BACKUP_DAYS` should
   match production; it defaults to 30.

   ```bash
   LEGAL_CONTROLLER_NAME="Example Maps GmbH" LEGAL_CONTROLLER_STREET="Example Street 1" \
   LEGAL_CONTROLLER_POSTAL_CODE="10115" LEGAL_CONTROLLER_CITY="Berlin" \
   LEGAL_CONTROLLER_COUNTRY="Germany" LEGAL_DATA_REQUEST_EMAIL="privacy@example.org" \
   LEGAL_DEPLOYMENT_JURISDICTION="DE-BE" LEGAL_SUPERVISORY_AUTHORITY_NAME="<authority>" \
   RETENTION_BACKUP_DAYS=30 \
   pnpm --filter @openmapx/api exec tsx scripts/privacy/export-from-database.ts \
     --socket-dir "$SCRATCH/socket" --database openmapx \
     --subject <account id> --case <privacy case id> --out "$SCRATCH/backup-export.zip"
   ```

   Leave out the `LEGAL_*` variables to use the snapshot's facts instead. The
   script stops with `PRIVACY_CONFIGURATION_INCOMPLETE` when a required fact is
   missing from both. The report inside the archive lists sources the scratch
   database could not answer, such as the managed timeline, for you to review.
   No extension runs against the snapshot: every extension the snapshot
   records as handling personal data, and every extension whose `ext_<id>`
   schema the snapshot holds, is listed under "Extensions that could not be
   asked"; review its tables in the restored `ext_<id>` schema and add what
   they hold about the person to your answer.

6. **Remove the container, its volume and the scratch files** once the
   archive is delivered through the agreed channel:

   ```bash
   docker rm -f openmapx-privacy-scratch
   docker volume rm openmapx-privacy-scratch-data
   rm -rf "$SCRATCH"
   ```

7. **Record the outcome on the case.** Resolve the `backup-retained-copies`
   task in **Privacy requests** with a reason code that names the snapshot
   checked, and complete the request when every task is resolved.

## Creating a backup

In the instance directory, the CLI takes an instance backup of every
backup-enabled volume in one command:

```bash
openmapx backup create                    # timestamp-named snapshot
openmapx backup create --name weekly      # explicit name
openmapx backup create --services postgis # a backup of named services only
```

With no `--name` the snapshot is named after the current timestamp. A custom name
may contain letters, numbers, dots, dashes, and underscores. Creating a snapshot
whose directory already exists is refused rather than overwriting it, and so is
a backup while the store already holds 512 backups. After a
successful snapshot, the CLI prunes backups older than `RETENTION_BACKUP_DAYS`;
the operations agent also performs that prune at startup and daily. Every
`backup` command except `list` holds the backup-store lock for its whole run.

The same actions are available without a shell, on **System → Backups** in the admin panel
([Admin panel](./admin-panel.md) maps the rest of the surface). Enter an optional
name, click **Create Backup**, and the operation runs as a background job. The
page's status strip shows the last instance backup, the next scheduled one, the
backup storage's free space, the stored backups, the last run and prune, and a
backup job that is running. The table lists every snapshot with its creation
time, purpose, scope, size, the applied release, its recorded checks and its
expiry; it refreshes on its own and links
straight to **Activity** so you can watch the job and read its log (see
[Monitoring](./monitoring.md)). Because the CLI and the admin UI both write to
`infra/docker/backups/`, a snapshot made one way shows up in the other. The
store is listed through the operations agent: while the agent is unavailable,
the page shows the schedule, the last run and a running job, but not the list.

Cancellation stops the CLI's artifact writers before removing an incomplete
snapshot. A PostgreSQL dump is supervised inside its database container, and a
volume archive has its own helper container with Docker init, which runs the
operations agent's image already on the host and is never pulled. A clean Docker
client exit alone does not confirm a dump completed. Community `pg_dump` images
must include Bash, and the Docker engine must provide `docker-init`.

An ordinary failure restarts stopped services within the original CLI deadline.
Cancellation instead limits cleanup to the process-group shutdown window.
Services can remain stopped if the authority
deadline expires or Docker's final SIGKILL interrupts rollback. Repeated terminal
signals can also interrupt cleanup subprocesses. Inspect service status before
restarting services through the normal admin or CLI workflow. If an archive
writer's removal cannot be confirmed, its incomplete directory is retained and
appears as an invalid backup. When the CLI can report this failure, its diagnostic
gives the unique `openmapx.backup-writer` label. After a hard kill, inspect helpers
with that label key. A delayed container creation can also leave an
inactive labelled helper holding its source volume. Confirm that helper is
inactive or removed before deleting retained partial files. Do not remove the
source volume. PostgreSQL backend cancellation depends on the dump's cancel
request reaching the server; a force-killed dump can leave a backend until it
detects the closed connection.

A published backup is retained if service restart fails or cancellation arrives
after publication. In the latter case the CLI exits 130 and the operation can
show failed or unknown even though the backup remains listed. A publication
error after the manifest rename also preserves the directory for inspection.
These checks do not add a crash-durability guarantee to archive data files.

**Preview expired backups** shows the current policy and its host/database source,
the eligible snapshots and their size, retained count, and unreadable expiry metadata.
The preview does not modify archives. Type **PRUNE EXPIRED BACKUPS** to queue deletion.
It expires after 15 minutes, and a changed policy, newly created backup, or replaced
archive requires a fresh preview. Only the original listed set is deleted; later
eligibility does not enlarge it. A lost response can be retried with the same
retained request. **Edit backup retention policy** opens the existing source-aware
platform setting, where host ownership can be explicitly adopted or restored.
Pruning and restore both honor the earlier of the current policy and stored expiry.

## Scheduled backups

OpenMapX takes an instance backup once a day. The API looks every five minutes
and starts the day's backup at its slot as a `backup.schedule.run` job in
**Activity**. By default the slot is a time between 04:00 and 04:59 UTC that is
fixed for each instance, so instances on one provider do not all start at once.
Set the schedule in **System → Backups** under **Schedule and retention**, or
with the `BACKUPS_*` variables in `infra/docker/.env`, which always win (see
[Configuration](../install/configuration.md)):

| Setting                   | Variable                   | Default                            |
| ------------------------- | -------------------------- | ---------------------------------- |
| `backups.scheduleEnabled` | `BACKUPS_SCHEDULE_ENABLED` | `true`                             |
| `backups.scheduleTime`    | `BACKUPS_SCHEDULE_TIME`    | blank: between 04:00 and 04:59 UTC |
| `backups.keepLocal`       | `BACKUPS_KEEP_LOCAL`       | `3`                                |
| `backups.keepOffHost`     | `BACKUPS_KEEP_OFF_HOST`    | `14`                               |
| `backups.verifyWeekly`    | `BACKUPS_VERIFY_WEEKLY`    | `true`                             |

A slot waits while an update, a configuration change, an extension install or
removal, or another backup operation is queued or running, and while an update
is open or its state cannot be read; the backup starts at the first tick after
that. A slot that was already served is not taken again, and a later slot
replaces one that is still waiting. After the API was down, it takes the most
recent missed slot once when it is back, never several. A slot from before the
instance was set up (its first account was created, or, before that, from
before the API started) is not taken, so a new instance's first scheduled
backup runs at its first slot after setup.

**While a backup runs**, scheduled or manual, **Collect diagnostics** and the
update check stay available, because both only read. Other host changes, such
as an update, are refused with a 409 that names the backup job. A manual
backup, restore, deletion or prune, and an extension update that takes a
backup, are refused with a 409 naming the scheduled backup that holds the
backup store. Try again when that job has finished.

### Count retention

Inside the `RETENTION_BACKUP_DAYS` ceiling, which still removes every backup
when it expires, the API also deletes local backups by count, oldest first, per
purpose:

- scheduled backups: `backups.keepLocal`, 3 by default;
- backups before an update: the newest 2;
- backups before an extension update: the newest 2 of each extension;
- manual backups: never by count, only when they expire.

Count retention never deletes a corrupt entry, an entry whose creation time
cannot be read, or the backup an open update would revert to. It pauses while a
backup, a restore, an update or an extension install runs. A deletion that
fails is tried again an hour later.

The operations agent prunes expired backups at startup and daily, under the
backup-store lock. The prune also removes the leftovers of an interrupted
import. It records what it could not handle in the backup check record and in
the **Expired backups could not be deleted** attention item, and prunes the
other entries regardless.

When the store reaches 512 backups, every new backup is refused before it
stops anything, the scheduled one included. Count retention never removes
manual backups, so delete the backups you no longer need with `backup delete`
or **Delete**, or lower `backups.keepLocal`. A backup is also refused while
`infra/docker/backups/` holds more than 530 entries of any kind; remove what is
not a backup.

### Attention items

The backup tick raises these items in the admin **Overview** attention list,
each linking to **System → Backups**, and resolves each once its condition has
cleared:

- **The scheduled backup failed**: a warning, critical when the run before it
  failed too.
- **A backup create, restore, delete or prune failed**: the most recent run of
  that operation failed.
- **No backup for N days**: no restorable instance backup is newer than 48
  hours while the schedule is on; critical after seven days.
- **The newest backup expires on … and nothing newer exists**: the newest
  restorable instance backup is more than 36 hours old and expires within three
  days, or within half the retention period when that is shorter.
- **Expired backups could not be deleted**: the last prune did not complete or
  has not run for 48 hours. The item names the entries it could not delete.
- **A restore test failed**, **Restore tests failed twice this week** or **No restore test passed for two weeks**: critical.
  The newest restore test failed, two restore test jobs failed this week before a result was recorded (no further test runs that week), or, with the weekly test on, neither of the last two full weeks since the instance was set up has a passing test.
  When several hold, the most recent one is raised, so an acknowledged failure does not hide a later one.
  It names the backup, resolves when a later test passes, and can be acknowledged; an acknowledged occurrence does not return.

## Listing and inspecting backups

```bash
openmapx backup list
```

This prints a table of the restorable snapshots under `infra/docker/backups/`
with their name, creation time, purpose (manual, scheduled, pre-update or
pre-extension-update), scope (the whole instance or named services), size and
recorded checks (the last integrity check and restore test). After the table it
lists each **corrupt** entry with its reason: no manifest, a malformed or
unsupported manifest, a missing file, or an unsafe entry (a symlink or another
entry that is not a directory, under a backup's name). Leftovers of an
interrupted import follow. `openmapx backup list --json` prints the same as
JSON, for scripts: `{ backups, importLeftovers }`, each backup with `name`,
`createdAt`, `expiresAt`, `purpose`, `scope`, `totalBytes`, `release` and
`checks`, and `corrupt` with `corruptReason` for an entry that is not
restorable. `backup list` takes no lock and only reads. The admin console lists
the same corrupt entries. A corrupt
entry can't be restored (the CLI errors, and the admin API returns a conflict).
You can still delete a corrupt backup directory to clean up, but `backup delete`
refuses an unsafe entry: inspect it, then remove it by hand from
`infra/docker/backups/` while no backup command runs.

To check that a backup is still intact, re-read its files:

```bash
openmapx backup verify weekly
```

`backup verify` compares every file of the backup with the size and SHA-256 in
its manifest and reads its recovery kit, then records the result as the
backup's integrity check. It exits with status 1 and names each file that does
not match when the backup is not intact. A full restore records the same check.

To prove that a backup's database loads, test-restore it:

```bash
openmapx backup verify weekly --restore-test
```

The restore test loads the instance backup's platform database dump into a throwaway PostGIS container without network access, secrets or other mounts, then removes the container and its volume.
The instance is not touched.
It takes about as long as a restore, and is skipped when the Docker filesystem would be left short of free space by three times the dump.
With `backups.verifyWeekly` on, the default, the API runs it once per ISO week on the newest instance backup.
**System → Backups** shows the last restore test with its result and, for a failed test, its cause, each backup's own result in the **Checks** column, and a **Test restore now** action for an instance backup.
One copy or restore test runs at a time, and none starts while an update is active.
A restore test started on the host holds the restore-test lock, and the page then says so and starts none.
If no such command is running any more, the lock was left behind: on the host, `openmapx control status` shows it as `restore-test`, and `openmapx control clear --lock restore-test` removes it.

## Restoring

Restoring overwrites the current contents of the targeted volumes with what's in
the snapshot, so treat it as a destructive operation.

```bash
openmapx backup list                       # find the snapshot name
openmapx backup restore weekly             # restore everything in it
```

For an OpenMapX database, four checks happen before any data is touched: the
backup must be within `RETENTION_BACKUP_DAYS`; the erasure journal and its key
must be readable and the journal must be cryptographically bound to that key;
the backup must not predate the journal's current coverage floor; and the
running release must know the backed-up schema. The API applies only migrations
newer than the newest one the database recorded, so an older API would start
against a newer schema without complaint. A restore is refused when the
snapshot's recorded migration is newer than the running release's
`databaseMigrationHead` (the rule rollback applies), and the message names the
snapshot's release: apply that release first, then restore. When the
configuration pins no release, the API migration journal of the code it runs
stands in for the release: a development checkout's, or for a backup or restore the
operations agent runs, the one its CLI was built with. If a targeted tar-volume service is running, or if a client of the
OpenMapX database being restored is running, the restore refuses unless you opt
in:

```bash
openmapx backup restore weekly --stop-running
```

With `--stop-running`, the CLI stops the required tar targets and, for an
OpenMapX database restore, every client of that database (`api`,
`data-manager` and `martin`), and restarts them after a successful restore. The
database server stays running because restoring the dump needs it. The API
restarts only after the erasure journal has been replayed. If replay fails after
the database was replaced, the API remains stopped so it cannot expose
resurrected account data.

Before it stops or changes anything, the CLI checks every file in the backup and
plans every database restore against the live server. A backup it refuses leaves
every service and volume as it was. What an operator needs to know:

- **The database's roles must exist first.** The roles belong to the PostgreSQL
  server, not to any database, and are not in the dump. PostGIS creates the
  platform's roles each time it starts, so to restore onto a new host or an
  empty volume, render and start `postgis` on the new instance first, then
  restore. A community service's own role (see
  [Community extensions](./community-extensions.md)) must likewise exist, and
  be able to log in, before its database is restored. A backup with objects of
  a role the server lacks, or of a role that cannot log in, is refused.
- **It needs disk space for a second copy** of the database while it runs: it
  restores into a scratch database and replaces the live one only once that
  succeeded.
- **The replaced database is kept** as `openmapx__previous`, and the CLI says
  so at the end of the restore. Drop it once you no longer need it
  (`DROP DATABASE openmapx__previous;` as the database superuser). Removing a
  community extension's data (**Remove data** at uninstall, or for data an
  uninstall kept) is refused for an extension whose database role owns objects
  in the kept database until that database is dropped: PostgreSQL can remove a
  role only once nothing in any database belongs to it. See
  [Uninstalling, and what happens to the data](./community-extensions.md#uninstalling-and-what-happens-to-the-data).
- **A failure leaves the live database as it was**, and the stopped services
  are started again. Clients still connected when the restored database
  replaces the live one are disconnected.
- **A backup must be in backup format 1**, whose database dumps are
  custom-format archives (`.dump`). A backup written before it, including one
  that holds plain SQL dumps (`.sql.gz`), is refused with "Unsupported backup
  format in …: the backup was written before backup format 1"; restore such a
  backup with the release that wrote it.

When it restores the OpenMapX database, the CLI also closes every job the
snapshot still shows as in progress, before the API restarts. That covers queued,
running and cancel-pending admin jobs; data-manager executions that are queued,
running, cancel-pending, interrupted without finishing, of unknown publication
outcome or holding unsettled child operations; and offline packages still being
prepared. They become failed with the reason "restored from backup", because the
process that owned them no longer exists and resuming them could repeat host
changes. An unknown publication is recorded as not started and the unsettled
child records are dropped, so the data manager's recovery pass cannot reopen the
job. The data manager deletes such a closed job three days after it finished,
once its request key can no longer be reused, on the same retention as its other
finished jobs. Finished jobs are untouched. If this step fails, the API stays
stopped.

**Do not restore while a configuration maintenance runs, and do not restore a
snapshot taken during one.** An update or a configuration apply holds a
configuration fence: one row in Data Manager's database that stops data jobs
until the operations agent settles it. The agent's own record of that
maintenance lives outside the database. Restoring the database while the fence
is held, or restoring a snapshot taken while it was held, leaves the two out of
step: data jobs then stay refused, or the agent's maintenance no longer finds
its fence. Wait until the update or apply has finished in **Activity**, and take
the pre-upgrade backup before starting the update (the update dialog does this
by default).

After the selected data has been restored and before restarting the API, the
CLI revalidates the journal/key pair and HMAC-matches restored
user IDs against `infra/docker/data/erasure/journal.jsonl` and deletes every
match as `openmapx_api`; the database's erasure trigger clears the account's
remaining traces, as for a deletion in the app. The journal contains neither raw user IDs nor email addresses. The journal
and `infra/docker/secrets/erasure-journal-key` are deliberately outside the
PostgreSQL dump; an instance backup's recovery kit holds copies from the time
of the backup, and the restore replays the live journal. Disaster-recovery
copies must include both. Do not rotate or
discard the key while a backup that could contain an erased account exists;
without the matching key, OpenMapX refuses the restore rather than risk
resurrecting data. Only the current bound journal and verified backup formats
are accepted; there is no legacy conversion or recovery workflow.
Compaction advances the coverage floor when old erasure requests are removed,
so later increases in backup retention do not re-enable unsafe older backups.

A restore runs per service: a service's database and its volumes are restored
together. To restore only part of a snapshot, name the services:

```bash
openmapx backup restore weekly --services postgis --stop-running
```

A restore of the OpenMapX database signs every user out, because the backup
holds no sessions. It restores neither the recovery kit nor the extension state.

The admin UI mirrors all of this. Click the restore action on a row, choose the
services to restore (each listed with its database and volumes), toggle **stop
running target services** if needed, and confirm. A backup whose whole contents
this release cannot restore, for example one with parts of a kind it does not
know, offers only the services it can restore. The restore runs as a
background job you can follow in **Activity**. A separate delete action removes a
snapshot directory entirely and cannot be undone.

:::note[Schema and version compatibility]

The API applies pending Drizzle migrations at boot, but protected database replay
runs before it resumes. The restored schema must already satisfy the current
erasure-replay contract. A compatible platform major version is only one check;
it does not guarantee that every older schema can be restored. Unsupported
schemas fail restore and leave the API stopped. There is no legacy-format
conversion or automatic recovery bypass.

:::

## Back up before you upgrade

Database migrations run on API startup and are forward-only. The update job
therefore takes a pre-update backup of the OpenMapX database (`postgis` only)
before it changes anything, unless you opt out in the update dialog in
**System → Updates** or with `--no-backup`, and `openmapx update revert`
restores it. A revert restores only the database, and like every database
restore it signs every user out.

A manual instance backup before an update is optional. Take one when you also
want to be able to return the other services' volumes, or a recovery kit from
just before the update:

```bash
openmapx backup create --name pre-upgrade-20261023
openmapx backup verify pre-upgrade-20261023
```

Restoring data after an upgrade also requires a compatible runtime
and schema; merely switching image tags does not reverse migrations. Follow
[Upgrading](../install/upgrading.md) and test the recovery sequence before a
production change.

## A reasonable routine

A practical baseline for a self-hosted instance:

- Keep the daily scheduled backup on, and set `backups.keepLocal` and
  `RETENTION_BACKUP_DAYS` to what your recovery policy and your disk allow.
- Keep the update's pre-update backup enabled; take a manual instance backup
  first when you also need the other volumes back.
- Copy the snapshot directories and current configuration/journal/key recovery
  material off the host, and protect each copy like the host itself.
- Act on the backup attention items, and run `backup verify <name>` on a backup
  before you depend on it.
- Verify the automatic policy with `backup prune --retention-days 30`; use
  `backup delete <name>` for an exceptional early removal.
- Test a restore in an isolated deployment, including erasure replay, API startup and required external services. Plan to rebuild excluded indexes as covered in
  [Preparing data](../install/preparing-data.md).

## Where to go next

Follow [Upgrading](../install/upgrading.md) for release changes,
[Preparing data](../install/preparing-data.md) for excluded indexes and
[Monitoring](./monitoring.md) for background-job results.
