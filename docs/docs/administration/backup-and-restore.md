---
title: Back up and restore
description: Verify a backup, protect an off-host copy, restore selected services or rebuild a lost host.
---

# Back up and restore

Run the commands below from the instance directory as its owner. In **Admin → System → Backups**, a full administrator can inspect backups, manage off-host copies and download archives. The API reads `infra/docker/backups/` through a read-only mount.

- For routine protection, [verify a backup](#creating-a-backup), [set a host timer](#scheduled-backups) and [store an encrypted copy elsewhere](#off-host-copies-and-encryption).
- To recover data, [restore on this host](#restoring) if the installation is intact. If you lost the host, configuration or keys, [rebuild on a new host](./rebuild-instance.md).

:::warning[Protect the entire backup]

Local backups are unencrypted. An instance backup contains user data **and** the keys needed to read stored credentials. Restrict access to the store. A backup on the same disk as the installation cannot protect you from losing the disk.

:::

## Create and verify a backup {/* #creating-a-backup */}

Wait for updates and configuration changes to finish. Keep the databases running. OpenMapX stops and restarts running services with archived volumes one at a time. Schedule an interruption and pause writes across related applications if their snapshots need to agree.

Use a unique name in place of `weekly` throughout this guide. Omit `--name` to use a timestamp.

```bash
openmapx backup create --name weekly
openmapx backup verify weekly
openmapx backup list
```

Look for `Backup weekly is intact` and `instance` scope. Check the release and expiry with `openmapx backup list --json`. Verification reads the recovery kit and checks file sizes and SHA-256 digests against the manifest. Investigate any [damaged files or interrupted work](#listing-and-inspecting-backups). Keep your last known good copy until you have a replacement.

<details>
<summary>Using a local source build</summary>

The launcher supplies the CLI image for volume archives. With `OPENMAPX_RELEASE=local`, run `docker build -f packages/cli/Dockerfile -t openmapx-cli:local .` from the checkout before creating or restoring a volume archive.

</details>

### Test the database

To check whether the database dump loads, run a separate restore test.

```bash
openmapx backup verify weekly --restore-test
```

The test creates and removes an isolated PostGIS container and volume. Allow time for a full restore and enough free space for three times the dump size above Docker's storage warning level. A skipped test is not a pass. Check **Checks** for the result. A test and live restore share a [lock](#if-a-restore-lock-remains).

To test the keys, extensions, erasure replay and other services too, [rehearse a full rebuild](./rebuild-instance.md) on an isolated host.

### What gets backed up

Use a full instance backup to recover a lost host. Adding `--services` to `backup create` produces a partial backup even if you list every service.

| Content                                                                                                                | Instance backup                               | Selected services (`--services`) |
| ---------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- | -------------------------------- |
| OpenMapX database, including accounts, saved places, settings, credentials and extension schemas                       | Yes                                           | If `postgis` is included         |
| Traefik certificates, managed Dawarich database and files, extension volumes                                           | Enabled services with declared backup targets | Selected targets only            |
| Recovery kit (configuration, keys, journal and instance identity)                                                      | Yes                                           | No                               |
| Installed extension files, approvals and records                                                                       | Yes                                           | No                               |
| Generated search, notable places, Overture and nearby places indexes, embeddings and offline packages                  | No                                            | No                               |
| Valkey cache, map tiles, routing graphs, transit builds, arbitrary bind mounts, external accounts and container images | No                                            | No                               |

Check `infra/docker/backups/weekly/manifest.json` for targets, versions, creation time, expiry and checksums. The recovery kit includes `.env`, the secrets key, erasure key and journal, offline-package key, applied service settings and service secrets. Recovering integration credentials requires both the database and matching secrets key.

Protect separate copies of current configuration, external secrets, private data sources and irreplaceable files. Keep release and extension images available in case a registry removes a digest.

<details>
<summary>Service overrides and Traefik access rules</summary>

The kit captures [service file overrides](../install/managing-services.md#service-file-overrides) from the last render. For files the service rewrites, it saves the operator's original. Generated routes, unrecognized files and changes to working copies stay out. Only a fresh-host rebuild restores overrides.

If a backup reports an override problem, check for missing files, edits and permissions under `infra/docker/overrides/services/`. The limits are 1 MiB per file, 256 files and 16 MiB encoded in total. Apply the intended configuration and test access before retrying. Never drop a restriction to make the backup pass.

Traefik can read rules the kit cannot reproduce. Check `infra/docker/state/host/traefik/dynamic/` for unexpected files and subdirectories. Keep custom rules directly in `infra/docker/overrides/services/traefik/config/dynamic/` with lowercase `.yml`, `.yaml` or `.toml` extensions. Keep the site private until you verify access.

</details>

<details>
<summary>Transit catalogues and local feed edits</summary>

The kit includes `infra/docker/data/overrides/feeds-overlay.json` if present and the selected Transitous and GBFS catalogue versions as a pair. It omits pending proposals, older versions, downloads and generated timetables. Protect private feeds and alternative files such as `TRANSITOUS_FEEDS_OVERLAY_PATH` separately. Backup always checks the default path.

A damaged selection or invalid overlay stops the backup. The deployment account must own and be the only writer to `infra/docker`, `infra/docker/data` and `infra/docker/data/overrides` if present. Check permissions even if you never edited a feed.

The overlay must be a regular file owned by the deployment account, at most 4 MiB, with no links. Keep it private, confirm Data Manager can read it and back up again before removing an earlier copy.

</details>

### Backups during data publications

Updates take a different kind of backup by default. These rollback snapshots keep published search and place data. Allow extra space and avoid updates during large publications.

- A platform update saves only the OpenMapX database.
- An extension update also saves the extension's declared backup volumes, including disabled services and existing volumes newly marked for backup. It dumps an extension's PostgreSQL database when running and copies its volume otherwise.

A publication can time out after about two minutes while the snapshot runs. The previous data remains available. Retry the failed build or wait for its next scheduled refresh. If the snapshot fails during publication, including with a database deadlock, check the update status and retry after publication.

After a rollback, check `openmapx data overture-status` before [resuming Overture matching](../features/overture-places.md#releases-and-regional-refreshes). If an interrupted job still appears active, allow up to 30 minutes from its last heartbeat. Keep the region's OpenStreetMap PBF available. Data Manager restarts extraction if it cannot find previously recorded matching work. For an unfinished nearby places planet build, choose **Discard candidate** and publish again.

## Scheduled backups

Run `openmapx backup run-due` every five minutes with [one host timer](#set-up-the-host-timer). It takes the daily instance backup, prunes local backups and [tests a restore weekly](#weekly-restore-test). PostGIS must be running. The API handles off-host copies and alerts, but local scheduling works without it.

Only the host operator can change the schedule. Edit `infra/docker/.env`. Configuration transfer omits these settings.

| Variable                   | Default | Effect                                                                                                                                      |
| -------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `BACKUPS_SCHEDULE_ENABLED` | `true`  | Set to `false` to stop daily instance backups. The timer still deletes old backups and runs weekly tests.                                   |
| `BACKUPS_SCHEDULE_TIME`    | Blank   | Enter `HH:MM` in UTC, for example `03:15`. A blank value selects a fixed time for this instance between 04:00 and 04:59 UTC.                |
| `BACKUPS_KEEP_LOCAL`       | `3`     | Keep 1 to 1,000 daily backups on this host.                                                                                                 |
| `BACKUPS_KEEP_OFF_HOST`    | `14`    | Keep 1 to 1,000 daily copies on the [off-host target](#off-host-copies-and-encryption).                                                     |
| `BACKUPS_VERIFY_WEEKLY`    | `true`  | [Test the database](#test-the-database) from the newest eligible local instance backup once a week. Set to `false` to skip automatic tests. |

The timer reads the file after recovering an interrupted archive. Pause the timer before editing if a backup would interrupt service. An empty file or invalid timer setting blocks scheduled work. **Reducing either count can delete older copies at the next corresponding retention run.**

[Apply the settings](../install/configuration.md#settings-and-their-variables) with `openmapx services start api`. A restart keeps the old environment. Check **System → Backups → Schedule and retention**. The next run time alone cannot confirm the timer is installed.

A new instance waits for the first scheduled time at or after database setup. Downtime triggers only the most recent missed backup. API restarts and account changes do not reset this schedule.

### Set up the host timer

On Linux with systemd, save the following as `/etc/systemd/system/openmapx-backup.service`. Replace the user, instance directory and launcher path with the ones from [installation](../install/getting-started.md). Use the deployment account with Docker access. Test the launcher from that directory first. Running it can immediately take a due backup and briefly stop services with archived volumes.

```ini
[Unit]
Description=Run due OpenMapX backup work
After=docker.service

[Service]
Type=oneshot
User=openmapx
WorkingDirectory=/home/openmapx/openmapx
ExecStart=/usr/local/bin/openmapx backup run-due
```

Save the following as `/etc/systemd/system/openmapx-backup.timer`.

```ini
[Unit]
Description=Check the OpenMapX backup schedule every five minutes

[Timer]
OnCalendar=*-*-* *:00/5:00
Persistent=true

[Install]
WantedBy=timers.target
```

Enable the timer and check its next invocation.

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now openmapx-backup.timer
systemctl list-timers openmapx-backup.timer
```

If you use cron instead, add this line to the deployment account’s crontab. Adjust both paths and make sure cron can find Docker.

```cron
*/5 * * * * cd /home/openmapx/openmapx && /usr/local/bin/openmapx backup run-due
```

After the first due time, find the completed backup in **System → Backups** and [verify it](#creating-a-backup). For systemd logs, run `sudo journalctl -u openmapx-backup.service`. A successful invocation can mean nothing was due.

<details>
<summary>If the daily backup is missing</summary>

Check `openmapx control status` and `openmapx services status`. A busy store, open update, restore or stopped `postgis` defers scheduled work. If another database such as managed Dawarich is stopped, only the daily backup waits. Check the log for the service to start.

The timer records one attempt per scheduled time. After an interruption, let the next check [recover the service](#listing-and-inspecting-backups) or run `openmapx backup run-due`. Inspect the recorded attempt and any backup with that name. A failed attempt gets no retry for that slot. [Take a manual backup](#creating-a-backup) if necessary.

</details>

### Weekly restore test

With `BACKUPS_VERIFY_WEEKLY` enabled, the timer tests the newest eligible local instance backup each week beginning Monday 00:00 UTC. It skips foreign imports and backups that failed verification. Any recorded pass, failure or skip counts, including a manual test. A test stopped before a result gets one more attempt that week.

An open update, restore, off-host copy or running test can delay the test. Systemd waits for a running test before starting the next timer check, including a due backup. Check **Checks** and **Needs attention** under **System → Backups** and the timer log.

### How long backups last {/* #count-retention */}

The timer keeps the [configured number of daily backups](#scheduled-backups), two local pre-update snapshots and two per extension. Manual backups expire by age only. **The age limit applies even to your last copy**, including off-host copies. With a one-day limit, yesterday's backup can expire before today's finishes. Allow time for missed or failed runs.

<details>
<summary>How the host chooses which backups to remove</summary>

The timer removes expired copies and applies counts after checking the daily schedule. If creation fails it only removes expired backups on that check. Foreign imports, failed verification, incompatible backups and unreadable entries do not displace good copies.

The timer waits during extension changes and configuration work, skips copies being read for off-host transfer and retries failed deletions. A download can fail if its backup disappears. Retry with a newer backup.

Without the timer, `backup prune` and completed `backup create` commands delete expired local copies. Neither applies the counts.

</details>

### Change maximum age

Set `RETENTION_BACKUP_DAYS` in `infra/docker/.env` to 1 through 36,500 whole days (default 30). Host commands read the file even if your shell sets another value. Pruning and ordinary restore use whichever comes first, the recorded expiry or the current limit.

- **Shortening retention** can permanently shorten local expiry dates even if applying the change later fails. Update the bucket lifecycle first. A local change does not rewrite existing remote objects.
- **Lengthening retention** cannot extend recorded deadlines or recover lost erasure journal coverage. Prune under the shorter policy first and verify remote pruning.

Review [service selection](../install/managing-services.md#service-selection). The first command starts every selected service, including stopped ones.

```bash
openmapx compose up
openmapx services recover-due
```

Check **System → Backups → Schedule and retention → Maximum backup age**. For **Unavailable**, inspect the host setting and [watchdog timer](./monitoring.md#set-up-the-watchdog-timer). After an interruption, finish applying the change and prune under the shorter policy before exporting affected backups.

### Delete old backups

Review expiry dates with `openmapx backup list --json`. Use `openmapx backup prune` to delete expired backups and import leftovers, or `openmapx backup delete NAME` for one local backup. Both prompt for confirmation unless you pass `--yes`. Scheduled deletion runs unattended. **Delete** in **System → Backups → Off-host copies** permanently removes the remote copy.

Unreadable update history can delay pruning. A backup needed to revert an [interrupted update](../install/upgrading.md#when-an-update-did-not-complete) can remain available for that operation beyond expiry. Recover promptly.

## Troubleshoot backup failures {/* #listing-and-inspecting-backups */}

Check `openmapx update status` if backup creation is blocked. An open update prevents new backups until you [recover it](../install/upgrading.md#when-an-update-did-not-complete). Investigate **Needs attention** if you have no recent restorable instance backup, a failed test, or a copy or prune failure.

- **Busy or insufficient space**. Wait for the named job and check free space. Creation reserves roughly 1.2 times the latest backup of the same scope above the critical reserve. The store refuses new backups at 512 snapshots or more than 530 total entries. Check for manual backups and import leftovers.
- **Interrupted creation**. The next `openmapx backup create` or timer check restarts only the service the backup stopped. Run `openmapx backup run-due` for immediate recovery and any due work. Check `openmapx services status` and the backup list. If a lease remains, [inspect it](../install/upgrading.md#operations-whose-outcome-is-unknown).
- **Partial directory**. Check for a complete backup first. Verify the helper labeled `openmapx.backup-writer` has stopped before removing partial files. Preserve the source volume.
- **Corrupt**. Check the manifest, missing files and permissions. Never restore an unverified replacement.
- **Foreign or incompatible keys**. Check the originating instance ID, host key files and their permissions. Such imports still expire, but do not count toward local backup health, replacements or weekly tests. You can test them manually. Managed off-host copying requires a matching identity and both readable matching keys.

## Off-host copies and encryption

### Encryption

Generate an [age](https://age-encryption.org/) identity on a separate machine and keep the private file there.

```bash
age-keygen -o openmapx-backup-key.txt
age-keygen -y openmapx-backup-key.txt
```

As the deployment user, edit `infra/docker/.env` on the host. Set `BACKUP_RECIPIENTS` to the public key printed by the second command. For multiple recipients, separate up to eight public keys with commas. Use all classic X25519 keys (`age1…`) or all hybrid keys (`age1pq1…`). Anyone with a matching private key can decrypt the whole backup, including the instance secrets.

Set up the [watchdog timer](./monitoring.md#set-up-the-watchdog-timer) so the host keeps publishing its status. A single status update expires after three minutes and later automatic copies can be blocked.

Run `openmapx services recover-due` and refresh **System → Backups**. Confirm that **Encryption for new copies and downloads** shows **On**.

- The API can read plaintext local backups. For downloads and off-host copies it uses the public keys in the latest host status. Until the host publishes new status, a transfer can still use the previous keys. Missing or stale status blocks transfers.
- CLI exports read the host file directly. Missing, invalid, mixed or unsupported keys block export. Local creation, verification and restore still work.

When rotating keys, test a new export with the new identity. Existing copies stay encrypted to the recipients used when they were created. Keep the old private keys until the last such copy expires.

### The S3 backup target

Keep personal data and secrets out of backup names and labels. The unencrypted `.omxbackup.json` sidecar contains them along with the instance ID, dates, digests and public recipients.

1. Prepare a dedicated bucket or prefix without Object Lock. Grant only the access needed to read, write, list and delete its objects and inspect versioning, Object Lock and lifecycle. Review the provider, agreement and retention policy before sending personal data.
2. Set lifecycle rules covering the prefix. Expire objects within retention plus one day, abort unfinished multipart uploads after one day and expire noncurrent versions within one day without a minimum version count. Uploads must complete within 24 hours. Versioned buckets require readable lifecycle rules. If an unversioned provider does not support lifecycle checks, independently verify deletion.
3. Under **System → Backups → Off-host copies**, enable **S3 Backup Target**. Save the endpoint without a path, region (default `us-east-1`), bucket and prefix, plus both credentials. Use HTTPS. Private endpoints use path-style requests. The privacy page shows the provider name. If you leave it blank, it shows the public endpoint hostname or a generic label for private storage.
4. Choose **Copy off-host now** on an eligible backup. Check **Activity** and verify that the target contains both a payload and its matching sidecar.

Keep the instance ID, endpoint, region, bucket, prefix and recovery credentials accessible away from the original host.

<details>
<summary>Example lifecycle rule for 30-day retention and the openmapx/ prefix</summary>

Add the rule to the bucket's existing policy. Keep unrelated rules.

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

</details>

The scheduled copy selects the newest eligible instance backup without a recorded integrity failure. The target checks access by writing, reading and deleting a probe. Investigate an incomplete pair or conflicting metadata before removing either object. Versioned storage can retain old versions for an extra day. The provider controls physical deletion.

### Download, export and import

**Download backup** requires an administrator sign-in within ten minutes and refuses impersonated sessions. On an iPhone, use a browser because the app cannot save backups.

For a CLI export, [configure recipients](#encryption) and choose a new output file. Export holds the store lock, so run outside the scheduled backup window.

```bash
openmapx backup export weekly --out weekly.omxbackup.age
```

Verify that the matching private key can open the exported file before relying on it. Protect copies against modification and apply expiry yourself. [Import files](./rebuild-instance.md#import-the-data-and-the-latest-erasure-journal) only from a trusted source.

## Restore on this host {/* #restoring */}

Use `backup restore` on an intact installation with the original keys. It leaves the host configuration, overrides and installed extension files in place. For a lost host or different keys, [rebuild separately](./rebuild-instance.md). Pre-beta backups cannot restore into beta, even for one service. [Install beta separately](../install/getting-started.md).

:::danger[Restore replaces live data]

Selected targets lose all changes since the backup. Restoring the OpenMapX database signs everyone out and ends sharing, even for links and invitations that were valid at backup time. It keeps the owners' saved data from the backup and clears stored provider approvals. Manual and scheduled database backups omit generated indexes, so allow time to [rebuild them](#rebuild-search-and-place-data). Schedule downtime and take a fresh safety backup. Once the previous database is deleted, only a backup can undo the replacement.

:::

1. Check **Activity** and `openmapx control status`. Wait for updates and configuration changes to finish. [Verify the backup](#creating-a-backup) and avoid snapshots made during configuration changes.
2. In **System → Backups**, choose **Restore instructions** to preview linked targets and exclusions. Compare service IDs, volume names and schema. An older release can refuse a newer migration. Use the original release for unsupported formats.
3. Confirm the **current** erasure journal and matching key, the original secrets key and the database roles are present. Reinstall missing extensions whose roles own data in the dump. Keep PostgreSQL running. For an empty volume, start `postgis` first.
4. Allow room for a second database and at least three times the dump size above the disk reserve. Each volume needs space for its unpacked contents beside the current ones.
5. Review the current host's provider overrides in `infra/docker/.env` before restarting clients. They still apply, even when the database has no approvals. Restrict outbound access until you have checked the restored accounts and endpoints. Use `--leave-stopped` to keep database clients offline after the restore.
6. Check the [notable places schedule](../install/configuration.md#notable-places-for-search). On startup, Data Manager can rebuild a missing index from public QLever. Set `NOTABLE_PLACES_REFRESH_CRON=off` to skip initial and scheduled builds.

Replace `weekly` with the verified name. Confirm at the prompt only when ready to overwrite **all targets** in this backup. For only the OpenMapX database, add `--services postgis`. The optional `--yes` skips confirmation.

```bash
openmapx backup restore weekly --stop-running
```

Use `--stop-running` to stop active volume targets. For a database restore, OpenMapX also stops clients it can identify in the resolved Compose configuration, including extensions and overrides. Use `--leave-stopped` to keep those services down while you check the restore. Stop external clients and any services whose connections are configured in mounted files yourself. Prevent reconnections until you finish. An open connection can block the swap. OpenMapX loads a scratch database before swapping databases and unpacks a service's archives before replacing any of its volumes.

Before restarting clients, OpenMapX replays later erasures and closes unfinished jobs from the snapshot. Check **Restored from backup** for extension differences. Verify sign-in, a known saved place and affected services.

### Repeat later decisions of an extension {/* #repeat-later-decisions */}

A backup doesn’t know what an extension’s operator denied, revoked or erased after it was made. OpenConditions therefore holds itself after every restore of the OpenMapX database, whether you restored it alone, left the services stopped or rebuilt the host. Until you release it, it contacts no publisher and shows no data, and traffic stays off the map.

The end of the restore prints what to do. Repeat those decisions, then release the instance as described under [after a restore](../guides/openconditions.md#after-a-restore). If an extension can’t hold itself, the restore fails and the live database stays in place. A [restore test](#weekly-restore-test) finds that out beforehand.

### Check sharing and providers after recovery

Check that an old list or route link no longer opens. Live links, snapshots, invitations and access granted through accepted invitations all end. Ask owners to sign in, check their saved lists and trips and create new links or invitations for the people they still want to share with. This cannot recall copies already saved by recipients.

Review the provider accounts and destinations before allowing traffic. Check [source approvals and restricted sources](./integrations-administration.md#approve-a-provider), [online maps and hosted fallback](../guides/map-tiles.md#online-openfreemap) and any MapTiler proxy permission. Reapprove only the services you intend to use. Reload the map and check the credits. A credential or provider selection alone does not grant permission.

### If a restore fails

Check each target separately. An interrupted volume replacement leaves the service stopped and blocks backups of that volume until you repeat the restore. Check for [pending erasure replay](#if-erasure-replay-stops) and [remaining locks](#if-a-restore-lock-remains) first.

<details>
<summary>If the replaced database still exists</summary>

The restore normally removes the replaced database. A warning about `openmapx__previous` means the old personal data remains. This copy blocks another restore and can prevent removing extension roles.

Verify the recovery before deleting anything. When you no longer need the old copy, run the exact command from the warning with the database service running. Here is the command for the OpenMapX database.

```bash
docker exec openmapx-postgis dropdb --force -U 'postgres' 'openmapx__previous'
```

</details>

### Rebuild search and place data

After restoring a manual or scheduled OpenMapX database backup, [rebuild the indexes you use](../install/preparing-data.md#search-index-and-overture-places).

1. Check that the source extracts are available and build the OpenStreetMap search index.
2. For notable places, check `openmapx data notable-places status` and wait for any active build to finish. Refresh the Wikidata index manually only if needed.
3. If you use Overture, run a full sync for the region you serve.
4. Check each result before [publishing nearby places](../developer/ambient-places-publication.md). The nearby places on/off setting survives the restore.

Saved places and notes remain in their lists. A saved Overture place can return no details until its region is available again. Check a known search and a saved place after publication. Request fresh offline packages as needed. The backup omits package files and their download records.

### If erasure replay stops

Keep the API and Data Manager offline. Fix the reported problem with the journal, permissions or schema. Never bypass the pending replay marker. For a same-host restore only, run the following, starting services only if replay succeeds.

```bash
openmapx backup replay-erasures &&
  openmapx services start api data-manager
```

Check other stopped clients separately. For an interrupted full rebuild, [resume the original run](./rebuild-instance.md#if-the-run-stops) instead.

### If a restore lock remains

A live `openmapx backup restore` and a restore test share the `restore-test` lock. If either command stops unexpectedly, its helpers can keep writing. Check them even if OpenMapX has already reclaimed the lock.

1. Run `openmapx control status` on the host. Look for `backup-restore` or `backup-restore-test`, the process ID and the time it took the lock. If a container ID is shown, the process ID belongs to that container. Check the command in that container with `docker top CONTAINER_ID`. The same process ID on the host can belong to another command.
2. Check each affected database container, including `postgis` for the OpenMapX database. Use `docker top CONTAINER_ID` to look for `pg_restore` and `psql` processes. List volume restore helpers with `docker ps --filter label=openmapx.backup-restore` and restore tests with `docker ps --filter label=openmapx.backup-verify`. Use `docker inspect CONTAINER_ID` to match their mounts to the affected backup or volume.
3. Wait for the holder and its helpers to finish. If you cannot confirm they have stopped, leave any lock and lease in place. Keep services stopped if a live restore was interrupted. Only after confirming they have stopped, run `openmapx control clear --lock restore-test` if the lock remains. Clearing it cannot stop a restore, undo changes or release a separate service lease.
4. After an interrupted live restore, [check each target](#restoring) and [resolve any operation with an unknown outcome](../install/upgrading.md#operations-whose-outcome-is-unknown) before retrying or restarting services. Keep the API and Data Manager stopped if [erasure replay is pending](#if-erasure-replay-stops).

Service alerts can resume two hours after `backup restore` takes its lease, even during a long restore. The lease still blocks conflicting restarts. An alert does not mean the restore has finished.

## Rebuild on a new host

Follow [fresh-host recovery](./rebuild-instance.md) with the latest erasure journal, even if you restore older data. Isolate the server first because recovery starts services with the original settings.

### If the run stops

If interrupted, preserve the recovery state and [resume the same rebuild](./rebuild-instance.md#if-the-run-stops) with the original backup and release.

## Personal data in backups

The database dump excludes sessions, sign-in proofs, mobile sign-in handoffs, verification tokens, issued OAuth tokens and signing keys. It retains linked-provider tokens encrypted under `BETTER_AUTH_SECRET`. Keep `infra/docker/secrets/secrets-key` unchanged to read vault credentials. It must be a single-link file owned by the deployment user, mode `0444`, with 43 bytes and no newline.

Deletion does not rewrite existing copies. Preserve the latest `infra/docker/state/api/erasure/journal.jsonl` and `infra/docker/secrets/erasure-journal-key` as accounts are erased. Never rotate or discard that key while affected backups exist. Journal compaction can make older snapshots unsafe even if you increase retention later. See [erasure checks](./data-subject-requests.md#user-erasure).

### Manual backup export for a privacy request

Never restore into production for a privacy request. Follow the [isolated database export procedure](./data-subject-requests.md#manual-backup-export-for-a-privacy-request) for the verified case.
