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
so a local backup is as sensitive as the host itself. Local archives are
compressed, not encrypted. Downloads and off-host copies are encrypted once you
set backup recipients (see
[Off-host copies and encryption](#off-host-copies-and-encryption)). Restrict
access, and test recovery in an isolated deployment before depending on it.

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
  When the host has an applied configuration, the kit also holds the service
  settings, integration settings and service secrets that configuration was
  rendered from, extensions' generated secrets among them, as
  `configuration.json`. This file includes the old host's provisioned database
  connection strings; the render drops them and uses the new host's role
  credentials. The kit's `.env` already holds the Postgres superuser password,
  so the kit is as sensitive as the host. Configuration generations themselves
  are not in it.
- **The extension state** (`extension-state.tar.gz`): the operations agent's
  records of the installed extensions, the community repository records with
  their approved grants and checkouts, and the installed integrations' files
  and records. Role password files are not in it.

`openmapx backup restore` restores databases and volumes only; it does not
write the recovery kit or the extension state back. A backup of named services
(`--services`), such as the backup before an update, holds neither.

### How a backup runs

Before dumping or stopping services, an instance backup checks that only
`postgis` supplies the `openmapx` database and that all required components
are planned. Database dumps stream while the database stays running. Services
whose volumes are archived stop **one at a time**. Each starts again
before the next one stops, under its own lease. The backup checks container state
inside the lease. Backup and restore leave exited, created and dead containers
stopped and treat all other states, including restarting, as active.
When another operation holds a service, the backup waits up to ten minutes for it. Plan for each service's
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
(a map of namespaced metadata tags, empty when none were attached), `expiresAt`,
the originating instance UUID (`instanceId`) and the SHA-256 fingerprints of the secrets key and the erasure journal key,
never the keys themselves. Volume archives retain the resolved Docker volume
name; database dumps retain the database/user target. A release reads manifests
of the format it knows and refuses those of a newer one. On another host
or Compose project, verify that these targets match the deployment you intend to
restore. A recorded volume name is not an automatic migration to a newly named
volume.

An instance backup must contain exactly one dump of the `openmapx` database
on `postgis`, its migration metadata, one recovery kit and one extension-state
archive. Before publishing an instance backup, creation and import check the
kit's instance UUID and both key fingerprints against the manifest. A kit
from another host is accepted when it matches its own manifest.
Creation, import and full restore refuse incomplete instances and
duplicate restore targets. Unknown component kinds remain available for
inspection and prevent full restore.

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
- the Valhalla, MOTIS, Photon, TileServer, Overpass and regol-server data directories

Rebuild those indexes from retained source data using
[Preparing data](../install/preparing-data.md). Preserve operator-only sources,
transit manifests and configuration separately when they cannot be reacquired.
Named-volume backups do not capture arbitrary bind-mounted data.

Redis (Valkey) is not backed up: it holds only caches, such as the transit
registry snapshot and the merged extension catalog, which the services fill
again after a restore.

Extension data is covered in three parts. The database dump holds every
`ext_<id>` schema and the platform tables that record extensions: their
settings and encrypted secrets, the installed versions and their migrations.
Those secrets need `secrets-key`, which the recovery kit carries. An extension
service's named volumes are captured when its manifest marks them
`backup: true`. An instance backup also holds the operations agent's extension
state: the community repository records with their approved grants and
checked-out files, and the installed integrations' files with their SHA-256
records, and its manifest lists each extension's id and installed version.
Role password files and images are not in it: community images are pinned by
digest and pulled again, and an image deleted from its registry leaves that
extension failed while the instance starts.

Only `openmapx backup restore-instance` writes the extension state back, on a
fresh host (see [Rebuild on a new host](#rebuild-on-a-new-host)). It restores
the extension records first, then provisions each extension's database roles
with new passwords, then restores the data, the order PostgreSQL needs, since
roles are in no database dump. On the same host, `openmapx backup restore`
leaves the extensions as they are. It reports an extension that differs from
the backup in the **Restored from backup** attention item, and refuses before
anything stops when the archive needs a database role of an extension that is
no longer installed: "This backup contains data of `<extension>`
`<version>`, which is not installed. Install it again, then restore." There is
no extension-scoped backup. Remote systems and unflagged volumes are outside
the backup.

:::caution[Save configuration and recovery material separately]

An instance backup's recovery kit holds `infra/docker/.env`, the key files, the
applied service settings and secrets and the erasure journal as they were when
the backup was taken, but it lies in the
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

Keep backups off the deployment host as well: a copy on the same disk does not
protect against disk loss. The S3 backup target copies instance backups for you
and deletes them again under the same retention (see
[Off-host copies and encryption](#off-host-copies-and-encryption)). For copies
you make with your own tools, verify their integrity, restrict access and apply
the same retention yourself: OpenMapX cannot remove copies in storage it does
not manage.

:::warning[Backups retain user data independently]
Ordinary synchronized content is not end-to-end encrypted. A database snapshot
contains the server-readable user fields and encrypted credentials that existed
when it was created. Deleting an account or individual row from the live
database does not rewrite existing snapshots.

Local backups are automatically removed after `RETENTION_BACKUP_DAYS` (30 by
default), or earlier by [count retention](#count-retention), and an expired
backup is refused even if its directory was copied back. The one exception
is the local backup needed to [resume an interrupted release revert](../install/upgrading.md#when-an-update-did-not-complete).
Expiry pruning keeps it during `revert-engines` and `revert-restore`. Only
that revert can restore it after expiry, with erasure coverage still required.
If release update history is unreadable, local expiry pruning stops to protect
recovery backups and expired copies can remain until you repair the records
and rerun pruning.

Format 1 requires the originating instance UUID for both instance and services
backups. The admin inventory sets `foreign` when that UUID differs from this
host's UUID or the host's UUID is unavailable. It sets `incompatibleKeys`
when a key fingerprint differs or either host key file is unreadable.
If the key check is unavailable, check the files and their permissions before
concluding that the keys have changed.

Backups with either flag still use disk space and expire normally. They remain
available for manual recovery and do not count toward local replacements,
weekly restore tests or backup health. They are ineligible for managed copies.

New snapshots also carry a portable `expiresAt` ceiling. Increasing retention
applies to new snapshots; it cannot make an old snapshot restorable again.
Before a UI-managed policy change, legacy manifests acquire their existing expiry
under the backup-store lock. A shorter policy lowers existing ceilings. If a later
configuration apply fails, the stricter expiry remains. When changing host-owned
environment values directly, run pruning under the old policy before increasing
it; the application cannot infer an earlier environment value after replacement.
Database restores replay the external pseudonymous erasure journal before they
finish, so an account deleted after the snapshot is deleted again. Restrict
every local and off-host copy, and encrypt every copy that leaves the host.
Copies on the S3 backup target expire like local backups; apply the same expiry
to any copy you make by other means. The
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

The instance deletes a copy on the S3 target at the earlier of its recorded
expiry and its creation time plus the current retention period. During
downtime, the bucket lifecycle window is the retention period plus one day
from upload, plus up to one more day for noncurrent versions (32 days in
total with the default 30-day retention). A normal deletion on a versioned
bucket can also leave the old version for that extra day. These intervals
determine eligibility for deletion, while the provider controls when it
physically removes the data. While the target is enabled, the privacy page adds that
copies are stored with the provider, named by the target's provider name or
endpoint, and whether they are encrypted. You remain responsible for a
processor agreement with that provider.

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
`backup` command except `list`, `verify --restore-test`, `replay-erasures` and
`restore-instance` holds the backup-store lock for its whole run;
`restore-instance` holds it while it restores the data.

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
backup runs at its first slot after setup. If a foreign backup, a backup
with incompatible or unavailable keys, or one that failed integrity already holds the
slot's name, the job reports the conflict and leaves the entry untouched.

**While a backup runs**, scheduled or manual, **Run checks** and **Create
report** on System → Health and the update check stay available, because they
only read. Other host changes, such
as an update, are refused with a 409 that names the backup job. A manual
backup, restore, deletion or prune, and an extension update that takes a
backup, are refused with a 409 naming the scheduled backup that holds the
backup store. Try again when that job has finished.

### Count retention

Within the `RETENTION_BACKUP_DAYS` ceiling, the API also deletes local backups
by count, oldest first, per purpose:

- scheduled backups: `backups.keepLocal`, 3 by default;
- backups before an update: the newest 2;
- backups before an extension update: the newest 2 of each extension;
- manual backups: never by count, only when they expire.

A failed integrity check excludes a backup from local count retention
and scheduled copying. The API checks the count again before executing
a queued deletion. Expiry still applies.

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
  hours while the schedule is on; critical after seven days. A failed
  integrity check excludes that backup from the latest restorable timestamp
  and from stale and expiry warnings.
- **The newest backup expires on … and nothing newer exists**: the newest
  restorable instance backup is more than 36 hours old and expires within three
  days, or within half the retention period when that is shorter.
- **Expired backups could not be deleted**: the last prune did not complete or
  has not run for 48 hours. The item names the entries it could not delete.
- **A restore test failed**, **Restore tests failed twice this week** or **No restore test passed for two weeks**: critical.
  The newest restore test failed, two restore test jobs failed this week before a result was recorded (no further test runs that week), or, with the weekly test on, neither of the last two full weeks since the instance was set up has a passing test.
  When several hold, the most recent one is raised, so an acknowledged failure does not hide a later one.
  It names the backup, resolves when a later test passes, and can be acknowledged; an acknowledged occurrence does not return.
- **Copying backups off-host failed** and **Off-host copies are not
  encrypted**: warnings about the S3 backup target; see
  [Off-host copies and encryption](#off-host-copies-and-encryption).

A completed restore raises **Restored from backup**, for information, until it
is acknowledged; see [Restoring](#restoring).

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
With `backups.verifyWeekly` on, the default, the API runs it once per ISO week on the newest eligible local instance backup.
A queued manual or weekly test checks the selected manifest before it starts. If another backup has taken the same name, the job is interrupted and does not count toward the weekly failure limit. Shortening the expiry alone does not interrupt the test.
You can still test an imported instance backup manually when either inventory flag is set.
Its individual result stays with the backup and never displaces one of the last 16 local tests.
Deleting the import or reusing its name does not change local health or the weekly test schedule.
**System → Backups** shows the last restore test with its result and, for a failed test, its cause, each backup's own result in the **Checks** column, and a **Test restore now** action for an instance backup.
One copy or restore test runs at a time, and none starts while an update is active.
A restore test started on the host holds the restore-test lock, and the page then says so and starts none.
If no such command is running any more, the lock was left behind: on the host, `openmapx control status` shows it as `restore-test`, and `openmapx control clear --lock restore-test` removes it.

## Off-host copies and encryption

A backup that leaves the host, as a copy on the off-host target, a download or
a host export, is one portable file: an uncompressed tar whose first member is
`manifest.json`, followed by the backup's files. With backup recipients set it
is encrypted with [age](https://age-encryption.org/) and named
`<name>.omxbackup.age`, otherwise it is plain and named `<name>.omxbackup`.
Local backups stay unencrypted in their private directory on the host that
holds the live keys.

### Encryption

Set **Backup recipients** under the platform configuration on
**System → Backups**, or `BACKUP_RECIPIENTS` in `infra/docker/.env` (see
[Configuration](../install/configuration.md)). Both take up to eight age public
keys, all of one kind: post-quantum hybrid keys (`age1pq1…`) or classic X25519
keys (`age1…`). Create a key on a machine other than the host and keep it
there:

```bash
age-keygen -o openmapx-backup-key.txt
```

Depending on its version, `age-keygen` writes a hybrid or a classic key; it
prints the public key, and `age-keygen -y openmapx-backup-key.txt` prints it
again. The instance only ever encrypts and never holds a key that decrypts, so
a copy stays closed even to someone who takes over the instance later.

New copies, downloads and exports use the recipients applied when they are
made. Existing copies keep theirs, which their sidecars list: after you remove a
key, the target section says how many copies still need it and until when.
Keep that private key until then. Nothing is re-encrypted. A recipient list
this release cannot encrypt to, such as a key of an unknown kind or keys of
both kinds, makes copies and downloads fail; they are never written in plain
instead. **System → Backups** then shows the encryption as "Unsupported keys"
with an alert, and each copy and download is refused with a message that names
the cause but no key.

Without recipients, downloads, exports and copies are plain and carry the
instance's secrets key and sign-in secret. While the target is enabled without
recipients, the **Off-host copies are not encrypted** attention item stays
raised.

### The S3 backup target

The built-in integration **S3 Backup Target** (`backup-target-s3`), disabled
by default, copies backups to S3-compatible object storage you choose. Set it
up from **Off-host copies** on **System → Backups**, or under
**Integrations**:

| Setting                   | What to enter                                                                                                                                                                   |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Endpoint URL              | The storage's S3 endpoint without a path. `http://` is accepted only for an address on your private network or this host, such as MinIO or `rclone serve s3`.                   |
| Region                    | The storage's region; providers without regions accept the default `us-east-1`.                                                                                                 |
| Bucket                    | The bucket, prepared as described below.                                                                                                                                        |
| Prefix                    | The folder inside the bucket, such as `openmapx/`, or empty for the top level.                                                                                                  |
| Path-style requests       | Addresses the bucket in the URL path; some self-hosted storage needs it, and private endpoints always use it.                                                                   |
| Provider name             | Optional. Shown on the privacy page and in the administration instead of the endpoint, such as `Hetzner Object Storage`.                                                        |
| Access key ID, secret key | A credential limited to the bucket that may read, write, list and delete objects and read the bucket's versioning, Object Lock and lifecycle settings. Stored as vault secrets. |

The settings and the two credentials are saved separately, in any order. Each
value is checked when it is saved, so a public `http://` endpoint or a
malformed bucket name is refused at once, even while other fields are empty.
Until all of them are set, an enabled target is not set up: it copies nothing,
its listing and a manual copy say "Set the endpoint and the bucket in the
target's settings; nothing is copied until then" or "Set the access key ID and
the secret access key in the target's credentials; nothing is copied until
then", and neither the copy failure nor the unencrypted copies attention item
is raised.

The target is tested with MinIO. AWS S3, Backblaze B2, Cloudflare R2, Wasabi,
Hetzner Object Storage, Scaleway, OVH and Garage are expected to work, as is
SFTP, WebDAV or a NAS share behind `rclone serve s3` on any host.

**Prepare the bucket.** Use a bucket without Object Lock: a locked bucket keeps
deleted backups and is refused. Add a lifecycle rule for the prefix that
expires objects one day after the backup retention (31 days with the
default of 30) and aborts incomplete multipart uploads after one day. The target section
shows the current-version settings. On a versioned bucket, including
Backblaze B2, add an expiration of at most one day after a version becomes
noncurrent, either in the same rule or in a separate rule covering the prefix. A noncurrent
expiration with `NewerNoncurrentVersions` keeps a number of old versions.
Remove that restriction or add a separate covering expiry without it.

A copy must finish within 24 hours: after that, the bucket rule and the
target's own cleanup abort the unfinished upload. As a rough guide, an uplink
of 10 Mbit/s uploads about 100 GB a day, so a larger backup on such an uplink
is never copied and its copy fails every day.

With the AWS CLI, for prefix `openmapx/`:

```json
{
  "Rules": [
    {
      "ID": "openmapx-backups",
      "Status": "Enabled",
      "Filter": { "Prefix": "openmapx/" },
      "Expiration": { "Days": 31 },
      "NoncurrentVersionExpiration": { "NoncurrentDays": 1 },
      "AbortIncompleteMultipartUpload": { "DaysAfterInitiation": 1 }
    }
  ]
}
```

```bash
aws s3api put-bucket-lifecycle-configuration --endpoint-url <endpoint> \
  --bucket <bucket> --lifecycle-configuration file://lifecycle.json
```

Before every copy, and when the Backups page lists a newly configured target,
OpenMapX writes, reads back and deletes a probe object and reads the bucket's
versioning, Object Lock and lifecycle settings. It refuses the bucket, and
copies nothing, with one of these messages:

- "Locked buckets keep deleted backups; use a bucket without Object Lock";
- "Versioned buckets keep deleted backups; add a rule that expires old
  versions, or use a bucket without versioning", also when a versioned
  bucket's lifecycle cannot be read;
- "Add the expiry rule shown on the target page", when no enabled rule covering
  the prefix expires objects within the retention period plus one day. A rule
  may be shorter than that; then copies become eligible for deletion earlier. Shorten the
  rule before you lower the backup retention.

Storage that does not implement the lifecycle read passes, and the status
strip and target section say that the rule could not be checked. Make sure
such storage removes old copies itself, since the instance deletes them only
while it runs.

Several instances may share a bucket and a prefix. Each copy is two objects
named after the instance id: `<instance id>.<name>.omxbackup.age` (or
`.omxbackup`) and, written last, its plaintext sidecar
`<instance id>.<name>.omxbackup.json`. Only a readable sidecar with a listed payload of the
recorded size counts toward retention. The listing reports incomplete pairs.
A retry skips the upload and continues pruning when the manifest matches.
If retention shortened the local expiry, the retry also accepts a match
on every other manifest field, including creation time, components and
their digests. A second SHA-256 digest binds the parsed manifest without
`expiresAt` to the original manifest checksum and all other sidecar fields.
This lets retries detect damaged metadata even for encrypted copies.
Every version 1 sidecar requires this digest. Neither object is
rewritten. An incomplete pair or a conflicting manifest stops the copy before
pruning. Check both versions and secure a good copy before removing the
damaged pair or choosing a new backup name. The sidecar holds the instance id, the backup's name, times, scope,
labels, release, size, checksums and the recipients' public keys, so you can
choose a backup without the key; it holds no personal data. An instance lists,
expires and cleans up only objects with its own instance id.

**What is copied.** Managed copies require a non-corrupt backup from this
instance and readable host keys that match both fingerprints. If either
`foreign` or `incompatibleKeys` is set, **Copy off-host now** is disabled
and its tooltip explains why. The API refuses the request before queuing
a job. For independent recovery, use
[**Download backup** or `openmapx backup export`](#download-export-and-import)
to save a portable file outside the managed target.

After the scheduled backup, the API selects the newest eligible instance backup
that has no recorded integrity failure. If it has no matching copy on the target,
the API queues a `backup.copy.run` job. **Also copy off-host** on **Create Backup**
requests a copy of the new backup. Only one copy or restore test runs at a time.
The scheduled copy waits while an update or configuration change runs.
A scheduled backup can run alongside a copy.
**Copy off-host now** is recorded in the audit log as `backup.copy`. Each copy
runs the retention on the target, and so does a
periodic task every six hours: a copy is deleted when the earlier of its
recorded expiry and its creation time plus the current retention period has
passed, scheduled copies beyond `backups.keepOffHost` (14 by default) are
deleted oldest first, and payloads without a sidecar and unfinished uploads of
this instance older than a day are removed. Copies of manual, pre-update and
pre-extension-update backups go only when they expire.

Shortening local retention does not change the expiry embedded in an
existing remote copy. Raising retention again before pruning can therefore
keep that copy longer, up to its original expiry. The local backup keeps
its shortened expiry.

**Deleting.** **Delete** on a backup asks where: on this host, on the target,
or both. A copy that exists only on the target can be deleted on its own, and
**Delete this instance's copies on the target** removes all of them, for
example before you disable the target.

**When a copy fails.** A copy or a retention run that fails raises the
**Copying backups off-host failed** warning, which clears only with the next
successful copy to that target or when the target is disabled. A refused
bucket counts as a failure. After two failed copies of the same backup, the
tick copies the next day's backup instead. A copy cut short by an API restart,
an update or a configuration change ends as `interrupted by restart`,
`interrupted by update` or `interrupted by handoff`, raises nothing and is
copied again once that has ended. A copy cut short by a restore, which ends
every read of a backup, or by the deletion of its backup ends as
`interrupted by restore` or `interrupted by deletion` and raises nothing
either.

Copies hold personal data and leave the instance: the provider becomes a
processor, and the agreement with it is yours to make. Keep the endpoint,
bucket, prefix and access key together with your age key and away from the
host: without them, you cannot fetch a copy after losing the host.

### Download, export and import

Protect backup storage against writes by others. Restrict write access on
the active target. For independently retained copies, use Object Lock or
write-once storage where available within your retention period. The managed
S3 target requires deletion for expiry and refuses locked buckets. Recovery restores archive contents as supplied,
including secrets and settings. Encryption protects confidentiality and the
digests detect damage. Neither authenticates who created a replacement archive
and sidecar. Supplying `--identity` requires encrypted input.

The launcher takes code with host authority only from the trusted release
repository. It checks the recorded release digest. The default repository is
`ghcr.io/openmapx/release-manifest`. If the kit names a different repository,
verify the namespace independently and pass
`--release-repository registry/namespace/release-manifest` to
`restore-instance`, including on resume.

**Download backup** on a backup's row streams its portable file. It needs a
sign-in from the last ten minutes, sending an older session to sign in again
first, and is refused to an impersonated session. Each download is recorded in
the audit log as `backup.download`. An interrupted download changes nothing.

On the host, `openmapx backup export <name> --out <file>` writes the same
bytes, and `openmapx backup import <file> --identity <key file>` adds a
portable file to the store, decrypting it with your age key. When the sidecar
of a copy lies beside the file under the same name with `.json` in place of
`.age`, import checks both the file and manifest digests against it and
reports the result. A present but unreadable, invalid or unsupported
sidecar stops import. Standalone exports can be imported without a sidecar.
The CLI then reports that it skipped pair validation. See the
[CLI reference](../developer/cli-reference.md#backup) for both.

:::caution[A host export blocks scheduled backups]

`openmapx backup export` holds the backup-store lock for its whole run, which
takes hours for a large backup. A scheduled backup that starts meanwhile fails
as busy and raises **The scheduled backup failed**. Export outside the backup
slot, or download from the admin panel, which does not hold the lock.

:::

Without OpenMapX, the stock `age` and `tar` tools open a copy:

```bash
mkdir NAME
age -d -i openmapx-backup-key.txt NAME.omxbackup.age | tar -x -C NAME
```

`NAME/manifest.json` lists each file's SHA-256, and the database dump restores
with stock `pg_restore`, as in the
[manual export procedure](#manual-backup-export-for-a-privacy-request).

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
snapshot's release. Apply a release that supports the recorded migration
before restoring. After a rollback the database can be ahead of the pinned
release. Backups continue with a warning. In that case `restore-instance`
refuses before writing recovery state or settings. Apply a compatible release
on the source host and take a new backup, or recover the dump manually
using a compatible release. When the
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
the database was replaced, the API and data-manager remain stopped so they
cannot expose resurrected account data, and the replay marker described below
keeps them from starting until the replay has finished.

Before it stops or changes anything, the CLI checks every file in the backup and
plans every database restore against the live server. A backup it refuses leaves
every service and volume as it was. What an operator needs to know:

- **The backup must belong to this instance's key set.** The manifest records
  the fingerprints of the secrets key and the erasure journal key, and a backup
  taken under other keys is refused with "This backup belongs to another key
  set; use restore-instance on a fresh host". A restored database could not
  open its secrets with this host's key. To move an instance to another host,
  follow [Rebuild on a new host](#rebuild-on-a-new-host).
- **The Docker filesystem needs room.** The restore refuses when the
  filesystem Docker keeps its data on would become critically full with three
  times the size of the database dumps being restored, and names the free
  space and the estimate. When that filesystem cannot be measured, it prints a
  note and goes on.
- **An extension whose data the backup holds must be installed.** See
  [What gets skipped, and why](#what-gets-skipped-and-why).
- **The database's roles must exist first.** The roles belong to the PostgreSQL
  server, not to any database, and are not in the dump. PostGIS creates the
  platform's roles each time it starts, so to restore onto an empty volume,
  render and start `postgis` first, then restore. A community service's own role (see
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

**The replay marker keeps the API down until replay has finished.** The
restore writes a one-row marker, the table `restore_replay_pending`, into the
restored database before it swaps that database in, so the marker arrives with
the data. Once every erasure is replayed and the restored jobs are closed, one
last transaction deletes the marker, records `backup.restored` in the audit log
and raises the **Restored from backup** attention item, which names the backup,
when it was taken and restored, any extension that differs from it, and that
every change after the backup is gone. While the marker is set, whatever
interrupted the restore, the API and data-manager refuse to start and the
one-off database migration that `openmapx services update` and updates run
refuses too, each with "This
database was restored and the erasure journal has not been replayed. Run
`openmapx backup replay-erasures`." A backup refuses to start meanwhile too.

Fix whatever stopped the replay, then run in the instance directory:

```bash
openmapx backup replay-erasures
openmapx services start api data-manager
```

`replay-erasures` reads the backup's name from the marker and, only when a
restore is waiting, stops the API and data-manager, replays the journal into
the live database, closes the restored jobs and clears the marker, then leaves
both stopped for you to start. With no marker it prints "No restore is waiting
for replay" and changes nothing. While a `restore-instance` run is open on the
host it refuses and names `openmapx backup restore-instance <name> --resume`,
which restores the rest of the backup before it replays (see
[If the run stops](#if-the-run-stops)).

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

## Rebuild on a new host

When the host is lost, `openmapx backup restore-instance` rebuilds the instance
on a fresh host from one instance backup: its configuration, keys, erasure
journal, extensions, databases and volumes, in the release that took the
backup. For a backup from a locally built release, use a compatible source
checkout for both start and resume. Run
`pnpm openmapx backup restore-instance <name> --local-release` there and add
`--resume` to continue an interrupted restore. The launcher refuses local
backups before writing restore state.

You need:

- an instance backup: a copy on the off-host target or a downloaded file;
- the age key the copy is encrypted to;
- for a copy, the target's endpoint, bucket, prefix and access key.

Keep the key and the target's details together, on a machine other than the
host and nowhere the host can reach: with the host gone, nothing else knows
them. If several instances share the prefix, keep your instance id with them
too.

1. Install Docker and the `openmapx` launcher as in
   [Getting started](../install/getting-started.md#1-install-the-launcher).
   Create the instance directory without `.env`, and do not render:

   ```bash
   sudo install -d -o openmapx -g openmapx /srv/openmapx
   cd /srv/openmapx
   sudo -u openmapx openmapx init . --no-env
   ```

2. Fetch the newest instance backup, and the one you want to restore if it is
   older, with the provider's own tool, using the endpoint, bucket, prefix and
   access key you kept with your key. Each copy is two objects,
   `<instance id>.<backup name>.omxbackup.age` and its sidecar
   `<instance id>.<backup name>.omxbackup.json`; every sidecar holds the
   instance id in its `instance` field. List them with
   `aws s3 ls s3://<bucket>/<prefix> --endpoint-url <endpoint>` or
   `rclone ls <remote>:<bucket>/<prefix>`, and fetch both objects of each
   backup with `aws s3 cp` or `rclone copy` into a directory inside the
   instance directory, such as `/srv/openmapx/restore`. A downloaded file
   works as well. Restore checks instance backups in order of creation, newest first,
   and uses the newest journal for this instance even if another file in
   that backup is damaged. Recovery stops if any named backup directory has an
   unreadable manifest, its name differs from the manifest, or a newer kit
   is unusable. Re-import the affected backup from protected storage
   so erased accounts stay erased.

3. Import each file. The key file must lie inside the instance directory or
   the current directory; put it there for the import only and remove it
   afterwards:

   ```bash
   openmapx backup import restore/<instance id>.<backup name>.omxbackup.age \
     --identity openmapx-backup-key.txt
   ```

   Each import prints the backup's name, creation time and release.
   For an off-host pair, confirm that it also reports `Sidecar verified`.
   If it reports a missing sidecar, fetch the matching sidecar and check
   the pair before proceeding.

4. Restore the instance, through the launcher, as the instance directory's
   owner:

   ```bash
   openmapx backup restore-instance <backup name>
   ```

   It switches to the backup's release by itself and prints each step: the
   preconditions, the recovery kit, the extension state, the first render, the
   database servers, the extension roles, the data, the second render and
   start, and the check. It refuses a host whose `openmapx` Compose project
   already has containers or volumes, or where
   `infra/docker/secrets/secrets-key` exists. It writes the kit's `.env` with
   `UID`, `GID`, `DOCKER_GID` and `OPENMAPX_HOST_DIR` set for this host and
   names each value it changed. Both renders use the kit's service settings
   and secrets, so the extensions start with the settings and generated
   secrets they had. When the newest instance backup in the store is
   not the one you restore, it asks "Is this the newest backup on any target?
   Erasures after it are lost." Answer only after checking the target;
   `--yes` answers yes. Restoring a large database takes hours.

5. Point DNS at the new host if its address changed. Traefik reuses the
   restored certificates or requests new ones.

6. Rebuild the engine datasets that the check at the end of step 4 lists as
   missing in its `openmapx data status` output; see
   [Preparing data](../install/preparing-data.md). Everyone signs in again.

The nightly restore rehearsal runs steps 2 to 4 and the check of step 6
against a real stack.

### If the run stops

Each step is recorded in `infra/docker/state/restore-instance.json`. Fix what
the error names, then continue from the step that did not finish:

```bash
openmapx backup restore-instance <backup name> --resume
```

`--resume` refuses another backup, a backup whose manifest changed and a
release other than the one the run started in. When the interrupted run's
launcher container is gone, `--resume` takes over its host lease. When it
cannot tell, because the run started outside the launcher or another run holds
the lease, it says so: once no other `openmapx` command runs on the host, run
the `openmapx control resolve --op <key> --as failed` it prints, then
`--resume` again.

While the run is open, nothing else starts the stack: `openmapx compose up`,
`compose render`, `services start`, `services restart` and the operations
agent, for starts and restarts alike, refuse with "A restore is in progress;
run `openmapx backup restore-instance <name> --resume`, or reset." The message
names the run's backup in place of `<name>` when the progress file gives it.
In the admin area a refused restart shows only as a failed job. The watchdog's
refused restarts count against its three restarts an hour, so it may raise
**The watchdog gave up restarting** for a service until the run is completed
and the service has been healthy for ten minutes; the item then clears by
itself. `openmapx backup replay-erasures` refuses too, because
the resume
restores the rest of the backup before it replays. A run stopped after the
platform database was swapped in leaves the replay marker, so the API refuses
to start until `--resume` has replayed. `postgis` may come back after a reboot;
that is harmless.

### Starting over

To abandon a run, remove the Compose project's containers and volumes and
everything the run wrote below `infra/docker`, keep the imported backups, and
begin again at step 1's `openmapx init`:

```bash
cd /srv/openmapx
docker ps -aq --filter label=com.docker.compose.project=openmapx | xargs -r docker rm -f
docker volume ls -q --filter label=com.docker.compose.project=openmapx | xargs -r docker volume rm
sudo find infra/docker -mindepth 1 -maxdepth 1 ! -name backups -exec rm -rf {} +
sudo -u openmapx openmapx init . --no-env
```

This is for a fresh host only: it deletes the configuration, the keys and the
data of whatever runs in this instance directory.

### After the rebuild

The rebuilt instance keeps the backup's instance id, so it lists, copies and
expires its own copies on the target as before. Acknowledge the **Restored
from backup** attention item once you have checked the instance, and update
through the normal update when you are ready. A restore test started on the
host and killed leaves the restore-test lock behind; check with
`openmapx control status` that no `backup verify --restore-test` runs, then
remove it with `openmapx control clear --lock restore-test`.

## Back up before you upgrade

Database migrations run on API startup and are forward-only. The update job
therefore takes a pre-update backup before it changes anything: a backup of
the `postgis` service alone, the `pg_dump` of the OpenMapX database without
any volume, recovery kit or extension state, unless you opt out in the update dialog in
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
- Set backup recipients and enable the S3 backup target, and keep the age key
  and the target's endpoint, bucket, prefix and access key together, off the
  host.
- Keep the weekly restore test on, act on the backup attention items, and run
  `backup verify <name>` on a backup before you depend on it.
- Verify the automatic policy with `backup prune --retention-days 30`; use
  `backup delete <name>` for an exceptional early removal.
- Rehearse [Rebuild on a new host](#rebuild-on-a-new-host) on a separate machine, including erasure replay, API startup and required external services. Plan to rebuild excluded indexes as covered in
  [Preparing data](../install/preparing-data.md).

## Where to go next

Follow [Upgrading](../install/upgrading.md) for release changes,
[Preparing data](../install/preparing-data.md) for excluded indexes and
[Monitoring](./monitoring.md) for background-job results.
