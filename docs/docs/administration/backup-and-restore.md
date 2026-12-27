---
title: Back up and restore
description: Verify a backup, protect an off-host copy, restore selected services or rebuild a lost host.
---

# Back up and restore

On the host, run `openmapx backup` from the instance directory as its owner to create, verify, delete and prune backups. As a full administrator, open **Admin → System → Backups** for their status, off-host copies and downloads. Both use `infra/docker/backups/`. The API lists the store through a read-only mount. For [daily backups](#scheduled-backups), set up a timer on the host.

- [Create and test an instance backup](#creating-a-backup) before making changes.
- [Keep an encrypted copy off the host](#off-host-copies-and-encryption) and store its decryption key separately.
- [Restore data on this host](#restoring) if the installation is intact.
- [Rebuild on a new host](#rebuild-on-a-new-host) if you lost the installation, configuration or keys.

:::warning[Protect the entire backup]

Local backups are unencrypted. An instance backup contains user data **and** the keys needed to read stored credentials. Restrict access to the store. A backup on the same disk as the installation cannot protect you from losing the disk.

:::

## Creating a backup

The launcher supplies the CLI image for volume archives. If you run from a source checkout with `OPENMAPX_RELEASE=local`, build the helper from that checkout with `docker build -f packages/cli/Dockerfile -t openmapx-cli:local .` before creating or restoring a volume archive.

Databases stay online during a dump. Services with archived volumes stop and restart one at a time. Schedule an interruption and pause writes across related applications if you need their snapshots to agree. Wait for any update or configuration change to finish before starting.

An open update blocks new backups, including a backup that was waiting for the store. Run `openmapx update status` and follow the [update recovery steps](../install/upgrading.md#when-an-update-did-not-complete) if the update was interrupted. Retry the backup once the update has ended.

Run the following host commands. Replace `weekly` with a unique name and use it throughout this guide. Omitting `--name` uses a timestamp.

```bash
openmapx backup create --name weekly
openmapx backup list
openmapx backup verify weekly
```

Look for `instance` scope, the expected release and a successful integrity check. Verify reads the recovery kit and checks file sizes and SHA-256 digests against the manifest. A failed verification names the damaged files. Keep an earlier verified copy until you have a replacement.

### Test the database

Run the following host command on an instance backup.

```bash
openmapx backup verify weekly --restore-test
```

The test loads the OpenMapX database into an isolated temporary PostGIS container and removes it and its volume. It leaves the live database untouched. A test and a live `backup restore` cannot run at the same time. If either is busy, [check the restore lock](#if-a-restore-lock-remains). Allow time for a full database restore and disk headroom for three times the dump size. Check **Checks** for the result. To test the keys, extensions, erasure replay and other services too, rehearse a [full rebuild](#rebuild-on-a-new-host) in a separate environment.

#### Weekly restore test

With `BACKUPS_VERIFY_WEEKLY` on, the [host timer](#set-up-the-host-timer) tests the newest local instance backup once in each week, starting Monday 00:00 UTC. It skips imports from another instance and backups that failed verification. A passed, failed or skipped test settles the week, as does a test you start yourself. A test that stops before it records a result is tried once more that week.

The timer starts no test during an open update, a restore, an off-host copy or another restore test. With systemd, the next check waits for a running test, so a daily backup that comes due meanwhile starts after the test ends. Check **Checks** and **Needs attention** in **System → Backups** for the result, and the timer's log for the cause of a test that stopped.

### What gets backed up

Manual and scheduled backups keep the data you need to recover the instance. The same exclusions apply when you select individual services.

| Content                                                                                                                | Instance backup                               | Selected services (`--services`) |
| ---------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- | -------------------------------- |
| OpenMapX database, including accounts, saved places, settings, credentials and extension schemas                       | Yes                                           | If `postgis` is included         |
| Traefik certificates, managed Dawarich database and files, extension volumes                                           | Enabled services with declared backup targets | Selected targets only            |
| Recovery kit (configuration, keys, journal and instance identity)                                                      | Yes                                           | No                               |
| Installed extension files, approvals and records                                                                       | Yes                                           | No                               |
| Generated search, notable places, Overture and nearby places indexes, embeddings and offline packages                  | No                                            | No                               |
| Valkey cache, map tiles, routing graphs, transit builds, arbitrary bind mounts, external accounts and container images | No                                            | No                               |

Check `infra/docker/backups/weekly/manifest.json` for actual targets, versions, creation time, expiry and component checksums. A [rollback snapshot](#backups-during-data-publications) has a different scope. Take a separate instance backup to recover a lost host.

The recovery kit includes `.env`, the secrets key, erasure key and journal, offline-package key, applied service settings and service secrets. To recover integration settings and credentials, restore the OpenMapX database and its matching secrets key. Keep independent protected copies of current configuration, external secrets, private data sources and any files you cannot regenerate. Keep required release and extension images available. A registry can remove a digest.

The kit saves the [service file overrides](../install/managing-services.md#service-file-overrides) used by the last render, including Traefik access rules. For a file the service rewrites, the kit saves the operator's initial file. Generated routes, unrecognized files and changes the service makes to its working copy stay out of the kit. Only a fresh-host rebuild restores overrides. Restoring data on the existing host leaves them in place.

If an instance backup reports a problem with overrides, check for edits or missing files under `infra/docker/overrides/services/`. Review the intended rules and permissions, apply the configuration and test access before retrying. Do not remove a restriction just to make a backup pass. Keep each file at or below 1 MiB. The kit accepts up to 256 files and 16 MiB of encoded overrides in total.

For Traefik, also check `infra/docker/state/host/traefik/dynamic/` for unexpected files or subdirectories. Traefik can load rules there that the recovery kit cannot reproduce. Keep custom rules directly in `infra/docker/overrides/services/traefik/config/dynamic/` with lowercase `.yml`, `.yaml` or `.toml` extensions. Keep the site private while you reconcile any differences and verify access.

For transit, the kit includes local feed edits at `infra/docker/data/overrides/feeds-overlay.json` and the selected Transitous and GBFS catalogue versions as a pair. It omits pending proposals, older versions, downloads and generated timetables. Protect private feed files and any alternative overlay path such as `TRANSITOUS_FEEDS_OVERLAY_PATH` separately. The backup always reads the default file if present.

A damaged catalogue selection or an invalid local overlay stops the instance backup. If the backup reports a problem with the overlay, check the permissions even if you have never edited a feed. The deployment account must own `infra/docker`, `infra/docker/data` and, if present, `infra/docker/data/overrides`. Only that account may write to those directories.

If the overlay exists, check that it is a regular file owned by the deployment account, at most 4 MiB, with no links. Keep the file private and check that Data Manager can read the edits. Repair the input and take a new backup before removing any earlier copy.

### Backups during data publications

By default, OpenMapX takes a rollback snapshot before a platform or extension update. It keeps published search and place data. A platform snapshot covers the OpenMapX database. An extension snapshot also includes the backup volumes declared by that extension's services, whether they are on or off, and existing volumes that only the new version marks for backup. It dumps an extension's own PostgreSQL database if it is running and copies its volume otherwise. Allow extra space for these snapshots and avoid running updates during large publications.

A publication can time out after about two minutes while the snapshot runs. The previous data remains available. Retry the failed build or wait for its next scheduled refresh. If the snapshot fails during publication, including with a database deadlock, check the update status and retry after publication.

After a rollback, check `openmapx data overture-status` before [resuming Overture matching](../features/overture-places.md#releases-and-regional-refreshes). If an interrupted job still appears active, allow up to 30 minutes from its last heartbeat. Keep the region's OpenStreetMap PBF available. Data Manager restarts extraction if it cannot find previously recorded matching work. For an unfinished nearby places planet build, choose **Discard candidate** and publish again.

## Scheduled backups

Set up **one timer on the host** to run `openmapx backup run-due` every five minutes. Each check takes the daily backup when it is due, deletes local backups that have expired or exceed the [count to keep](#count-retention) and runs the [weekly restore test](#weekly-restore-test), even when the API is down. It needs a running PostGIS service. The API still handles off-host copies and alerts.

See **System → Backups → Schedule and retention** for the schedule and copy limits applied to the API. Only the host operator can change them. Configuration transfer leaves them out. An enabled schedule and a next run time do not confirm a timer is installed.

To change the schedule, edit the existing `infra/docker/.env` as the deployment account. Set only the values you need.

| Variable                   | Default | Effect                                                                                                                                      |
| -------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `BACKUPS_SCHEDULE_ENABLED` | `true`  | Set to `false` to stop daily instance backups. The timer still deletes old backups and runs weekly tests.                                   |
| `BACKUPS_SCHEDULE_TIME`    | Blank   | Enter `HH:MM` in UTC, for example `03:15`. A blank value selects a fixed time for this instance between 04:00 and 04:59 UTC.                |
| `BACKUPS_KEEP_LOCAL`       | `3`     | Keep 1 to 1,000 daily backups on this host.                                                                                                 |
| `BACKUPS_KEEP_OFF_HOST`    | `14`    | Keep 1 to 1,000 daily copies on the [off-host target](#off-host-copies-and-encryption).                                                     |
| `BACKUPS_VERIFY_WEEKLY`    | `true`  | [Test the database](#test-the-database) from the newest eligible local instance backup once a week. Set to `false` to skip automatic tests. |

The timer checks the file after recovering any interrupted archive. An empty file or an invalid value blocks scheduled backups, retention and restore tests. Pause it before making changes if a backup would interrupt service. Lowering `BACKUPS_KEEP_LOCAL` deletes older local backups on the next check. Lowering `BACKUPS_KEEP_OFF_HOST` can delete older copies on the next off-host retention run. From the instance directory, [apply the host settings](../install/configuration.md#settings-and-their-variables) with `openmapx services start api`. A restart keeps the old environment. Check the values and the next run in **System → Backups**.

A new instance waits for the first scheduled time at or after database setup. After downtime, OpenMapX catches up only the most recent missed backup. Restarting the API, creating the first account or deleting an account does not change the setup time.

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

After the first due time, check **System → Backups** for the completed backup and [verify it](#creating-a-backup). For systemd logs, run `sudo journalctl -u openmapx-backup.service`. A successful timer invocation can mean there was nothing due. The command defers work for a busy store, an open update or a restore in progress. If `postgis` is stopped, the daily backup, retention and restore test all wait. If another database in the backup is stopped, such as the one of managed Dawarich, only the daily backup waits. The log then names the service to start. Resolve a persistent conflict with `openmapx control status` and check `openmapx services status` before restarting any service.

The host records one attempt per scheduled time. After an interruption, let the next check [recover the service](#listing-and-inspecting-backups) and inspect the recorded attempt, or run `openmapx backup run-due` yourself. A failed attempt is not retried that day. Inspect any existing backup under that name and [take a manual backup](#creating-a-backup) if necessary.

### Count retention

The defaults keep three local scheduled backups and fourteen scheduled copies off-host. Locally, two backups before an update and two per extension before extension updates are also retained. Manual backups expire by age only.

On each check, the host timer deletes local backups that are past the age limit or beyond these counts. It does so after trying the daily backup. If that backup fails, the check deletes only backups that are past the age limit. The counts leave out imports from another instance, backups that failed verification or that the running release refuses to restore, and entries the timer cannot read. The timer waits while Admin installs or removes an extension or applies configuration, and skips a backup that an off-host copy is reading. A deletion that fails is logged and tried again on the next check. A download in progress can fail when a check removes that backup. Start the download again from a newer backup. Without the timer, `openmapx backup prune` and each completed `openmapx backup create` delete expired backups. Nothing applies the counts.

The age limit applies to manual backups and off-host copies too. Only the host operator can change it. Pruning and ordinary restore use the earlier of the recorded expiry and the current limit.

Applying a shorter limit can bring forward the expiry dates recorded on local backups, even if the configuration change later fails. For example, if you reduce the limit from 30 days to 7, raising it to 60 later cannot extend a recorded 7-day deadline. Raising the limit cannot restore lost journal coverage.

Update the bucket lifecycle before shortening the limit. Before raising it, prune under the shorter policy and verify remote pruning. Changing a local expiry does not change an object already stored off-host.

Set `RETENTION_BACKUP_DAYS` in `infra/docker/.env` to a whole number from 1 to 36,500. The default is 30 days. Host backup commands read this file even if your shell sets a different value. Review the [selected services](../install/managing-services.md#service-selection) first because `openmapx compose up` starts all selected services, including stopped ones.

Allow more than one day if you rely on daily backups. With a one-day limit, the last backup can expire before its replacement finishes. A missed or failed run can leave you without a restorable backup even if the count allows several. Check the [host timer](#set-up-the-host-timer) and [create a backup](#creating-a-backup) before the last one expires if necessary.

From the instance directory, run `openmapx compose up` and then `openmapx services recover-due` to publish the applied policy. Check **System → Backups → Schedule and retention → Maximum backup age**. If it says **Unavailable**, check the host setting and the [host timer](./monitoring.md#set-up-the-watchdog-timer) before relying on the new limit.

If applying the change is interrupted, finish applying it and verify the displayed age. Before exporting backups created during the interruption, prune under the shorter policy.

Manual deletion and pruning require confirmation. Omit `--yes` to confirm at a terminal. Scheduled retention continues unattended.

To inspect the impact, run `openmapx backup list --json` on the host and check the expiry dates. Then run `openmapx backup prune --yes` to delete the expired backups on this host. `openmapx backup delete <name> --yes` permanently removes one local backup. In **System → Backups → Off-host copies**, **Delete** permanently removes a copy from the target. Unreadable update history can delay pruning. The backup needed for an interrupted release revert can stay available for that operation beyond expiry. [Resolve the update](../install/upgrading.md#when-an-update-did-not-complete) promptly.

### Listing and inspecting backups

Use `openmapx backup list --json` for inventory. Investigate **Needs attention** if you have no recent restorable instance backup, a failed test, or a copy or prune failure.

- **Busy or insufficient space**. Wait for the named job and check free space. Creation reserves roughly 1.2 times the latest backup of the same scope above the critical reserve. The store refuses new backups at 512 snapshots or more than 530 total entries. Check for manual backups and import leftovers.
- **Interrupted creation**. After an interrupted archive, the next `openmapx backup create` or timer check restarts only the service the backup stopped. To recover now, run `openmapx backup run-due`. This also runs any scheduled work that is due. Check `openmapx services status` and the backup list. If a lease remains, [check the interrupted operation](../install/upgrading.md#operations-whose-outcome-is-unknown). A complete backup or a partial directory can remain. Check that the helper bearing the `openmapx.backup-writer` label has stopped before removing partial files. Preserve the source volume.
- **Corrupt**. Check the manifest, missing files and permissions. Never restore an unverified replacement.
- **Foreign or incompatible keys**. Check the originating instance ID, host key files and their permissions. Such imports still expire, but do not count toward local backup health, replacements or weekly tests. You can test them manually. Managed off-host copying requires a matching identity and both readable matching keys.

### If a restore lock remains

A live `openmapx backup restore` and a restore test share the `restore-test` lock. If either command stops unexpectedly, its helpers can keep writing. Check them even if OpenMapX has already reclaimed the lock.

1. Run `openmapx control status` on the host. Look for `backup-restore` or `backup-restore-test`, the process ID and the time it took the lock. If a container ID is shown, the process ID belongs to that container. Check the command in that container with `docker top CONTAINER_ID`. The same process ID on the host can belong to another command.
2. Check each affected database container, including `postgis` for the OpenMapX database. Use `docker top CONTAINER_ID` to look for `pg_restore` and `psql` processes. List volume restore helpers with `docker ps --filter label=openmapx.backup-restore` and restore tests with `docker ps --filter label=openmapx.backup-verify`. Use `docker inspect CONTAINER_ID` to match their mounts to the affected backup or volume.
3. Wait for the holder and its helpers to finish. If you cannot confirm they have stopped, leave any lock and lease in place. Keep services stopped if a live restore was interrupted. Only after confirming they have stopped, run `openmapx control clear --lock restore-test` if the lock remains. This removes the lock. It cannot stop a restore, undo changes or release a separate service lease.
4. After an interrupted live restore, [check each target](#restoring) and [resolve any operation with an unknown outcome](../install/upgrading.md#operations-whose-outcome-is-unknown) before retrying or restarting services. Keep the API and Data Manager stopped if [erasure replay is pending](#if-erasure-replay-stops).

Service alerts can resume two hours after `backup restore` takes its lease, even during a long restore. The lease still blocks conflicting restarts. An alert does not mean the restore has finished.

## Off-host copies and encryption

### Encryption

Generate an [age](https://age-encryption.org/) identity on a separate machine and keep the private file there.

```bash
age-keygen -o openmapx-backup-key.txt
age-keygen -y openmapx-backup-key.txt
```

As the deployment user, edit `infra/docker/.env` on the host. Set `BACKUP_RECIPIENTS` to the public key printed by the second command. For multiple recipients, separate up to eight public keys with commas. Use all classic X25519 keys (`age1…`) or all hybrid keys (`age1pq1…`). Anyone with a matching private key can decrypt the whole backup, including the instance secrets.

Run `openmapx services recover-due` and refresh **System → Backups**. Check that **Encryption for new copies and downloads** shows **On**. The API has read-only access to the local backups, including plaintext database dumps and volumes. It encrypts downloads and off-host copies with the public keys from the latest host status. Until the host publishes new status, a transfer can still use the previous keys. Missing or stale status blocks these transfers. CLI exports read the host file directly. Missing, invalid, mixed or unsupported keys block export. You can still create, verify and restore local backups without export keys.

When rotating keys, test a new export with the new identity. Existing copies stay encrypted to the recipients used when they were created. Keep the old private keys until the last such copy expires.

### The S3 backup target

1. Prepare a dedicated bucket or prefix without Object Lock. Grant only the access needed to read, write, list and delete its objects and inspect versioning, Object Lock and lifecycle. Review the provider, agreement and retention policy before sending personal data.
2. Set lifecycle rules covering the prefix. Expire objects within retention plus one day, abort unfinished multipart uploads after one day and expire noncurrent versions within one day without a minimum version count. Uploads must complete within 24 hours. Versioned buckets require readable lifecycle rules. If an unversioned provider does not support lifecycle checks, independently verify deletion.
3. Under **System → Backups → Off-host copies**, enable **S3 Backup Target**. Save the endpoint without a path, region (default `us-east-1`), bucket and prefix, plus both credentials. Use HTTPS. Private endpoints use path-style requests. The privacy page shows the provider name. If you leave it blank, it shows the public endpoint hostname or a generic label for private storage.
4. Choose **Copy off-host now** on an eligible backup. Check **Activity** and verify that the target contains both a payload and its matching `.omxbackup.json` sidecar. The sidecar is readable without a key and includes the instance ID, backup name, labels, dates, digests and public recipients. Keep personal data and secrets out of names and labels. Keep the instance ID, endpoint, region, bucket, prefix and recovery credentials accessible away from the original host.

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

**Download backup** requires an administrator sign-in within ten minutes and refuses impersonated sessions. The iPhone app cannot save backups, so use a browser there. For an independent encrypted copy, after configuring recipients, run the following outside the scheduled backup window. A CLI export holds the store lock until it finishes.

```bash
openmapx backup export weekly --out weekly.omxbackup.age
```

Verify that the matching private key can open the exported file before relying on it. The filename alone does not establish encryption. Secure independent copies against modification and apply expiry yourself. Encryption protects confidentiality and checksums detect damage. Neither proves who created a replacement archive. Only import backups from a trusted source.

## Restoring

**Do not restore a pre-beta backup into beta.** This applies to individual services and full instance rebuilds. [Install beta from scratch](../install/getting-started.md).

:::danger[Restore replaces live data]

Changes since the backup will be lost on the selected targets. Restoring a manual or scheduled database backup replaces the entire database, including any search and place indexes you have built on this host. Allow time to [rebuild the indexes](#rebuild-search-and-place-data). Restoring the OpenMapX database signs everyone out. Schedule downtime, take a fresh safety backup and avoid snapshots made during configuration changes. For a lost host or a different key set, use [Rebuild on a new host](#rebuild-on-a-new-host).

Before restarting Data Manager, check the [notable places schedule](../install/configuration.md#notable-places-for-search). With the schedule enabled, Data Manager starts rebuilding a missing index on startup. By default it requests Wikidata from public QLever. Set `NOTABLE_PLACES_REFRESH_CRON=off` to skip both the initial build and scheduled refreshes.

:::

1. Check **Activity** and `openmapx control status` for running operations. Wait for updates and configuration changes to finish. List and verify the backup. Check that service IDs, volume names and the schema match the intended deployment. An older release can refuse a newer migration. Use the original release for unsupported backup formats.
2. Confirm you have the **current** erasure journal and its matching key, as well as the original secrets key. Keep PostgreSQL running. Start `postgis` first on an empty volume. Reinstall any missing extension whose role owns data in the dump. Allow space for a second database and at least three times the dump size above the disk reserve. An archived volume also needs room for its unpacked contents beside the current ones.
3. In **System → Backups**, choose **Restore instructions** on the verified row to review the services, any targets that must be restored together and what the backup leaves out. Opening the preview makes no changes.
4. From the instance directory on the host, run the command below **only when ready to overwrite all targets in `weekly`**. Replace `weekly` with the verified backup name. Add `--services postgis` to limit the restore to the OpenMapX database.

```bash
openmapx backup restore weekly --stop-running --yes
```

`--yes` confirms replacement. Omit it to confirm at a terminal. `--stop-running` stops active volume targets and database clients, including the API, Data Manager and Martin. The restore loads a scratch database before replacing the live one, and unpacks all archived volumes of a service before replacing any of them. Targets recover independently. Check each service after a failure. If replacing a volume was interrupted, its service stays stopped until you run the restore again, and backups that include the volume fail until then. This command leaves the existing host configuration and installed extension files in place.

Before the API restarts, OpenMapX replays later account erasures and closes unfinished jobs from the snapshot. Check **Restored from backup** for extension differences. Verify sign-in, a known saved place and affected services.

A successful restore deletes the database it replaced. The only way back is a backup you took before the restore. If the command warns that the replaced database is kept as `openmapx__previous`, it could not delete it. The copy holds the old personal data and can block the removal of extension roles, and the next restore refuses to start while it exists. Once you have verified the recovery and no longer need the copy, run the command from the warning while the database service is running. For the OpenMapX database it is:

```bash
docker exec openmapx-postgis dropdb --force -U 'postgres' 'openmapx__previous'
```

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

Check other stopped clients separately. For an interrupted full rebuild, [resume the original run](#if-the-run-stops) instead.

## Rebuild on a new host

Use an **instance** backup. A services-only snapshot lacks the recovery kit and extension state. A rebuild restores the recorded release. To move from pre-beta to beta, [start with a fresh installation](../install/getting-started.md).

**Isolate a test rebuild before starting.** The restore starts services automatically with the original instance ID. Block access to the live backup target and other production systems so a test instance cannot copy or prune real backups. Restrict outbound access before starting if the test host must avoid public services. Data Manager can [request Wikidata on startup](#restoring).

1. Prepare a [fresh host and launcher](../install/getting-started.md#1-install-the-launcher). In the new private instance directory, run `openmapx init . --no-env` and `mkdir -m 700 restore`. Leave the new host's transit configuration and service overrides empty. Do not copy catalogue lock files, render or start services. Existing OpenMapX containers, volumes or a generated secrets key block this operation.
2. Retrieve **the newest instance backup from all your targets** and the one you want to restore if it is older. Put each payload and matching sidecar in `restore/`. Use your provider's tools and preserve the original filenames. A standalone download can lack a sidecar.
3. Import each backup. Make the matching age identity available in the private working directory temporarily. Substitute the actual filename below. Check the printed backup name and release. For managed copies, require `Sidecar verified`. Remove the temporary key copy after import.

   ```bash
   openmapx backup import restore/INSTANCE.weekly.omxbackup.age --identity openmapx-backup-key.txt
   openmapx backup verify weekly
   ```

4. Check for erasures made after the newest available copy. The rebuild uses the newest usable journal for the instance in the local store. It cannot replay requests that never reached that copy. Resolve any missing coverage before exposing data. Re-import damaged or missing newer kits. Only confirm the newest-backup prompt after checking every target.
5. **Before starting the rebuild**, block public traffic to the new host, block its access to the backup target and restrict access to Admin and the host CLI. The rebuild starts services automatically and can restore old recipients, including public keys you have since removed. The private key used for import does not set future recipients.
6. Run `openmapx backup restore-instance weekly`. The launcher selects the recorded release, restores settings, keys and extension records, recreates roles, restores data and starts services. Check the final report and `openmapx data status`.
7. Compare `BACKUP_RECIPIENTS` in the restored `infra/docker/.env` with the current approved list. [Correct the recipients](#encryption) and test a new export with a current private key before allowing downloads, other exports or off-host copies. If you have no approved recipients, clear the setting to keep transfers blocked. Keep test instances isolated.
8. From the instance directory, run `openmapx services recover-due` to publish the restored instance ID and backup policy. Admin needs fresh host status to list off-host copies. Review the [restored schedule and copy limits](#scheduled-backups) and the [maximum backup age](#count-retention) before reconnecting the backup target. On the replacement host, set up both the [minute watchdog timer](./monitoring.md#set-up-the-watchdog-timer) and the [backup timer](#set-up-the-host-timer) after these checks. Leave both timers off on test instances.
9. Review the restored service overrides against current access policy. A backup can bring back retired passwords or proxy rules. Replace outdated credentials and apply any changes. For [Traefik basic authentication](../guides/supporting-infrastructure.md#check-the-routes), verify that a private window prompts for credentials, the current credentials work and retired ones fail before reopening access.
10. Check the restored feed edits and selected catalogue versions. Restore any external feed files before the next transit build. [Rebuild missing engine data](../install/preparing-data.md) and [restore search and place coverage](#rebuild-search-and-place-data). Verify service health, then update DNS and check HTTPS and fresh sign-in.

The launcher trusts `ghcr.io/openmapx/release-manifest`. Independently verify any alternative repository before giving `--release-repository registry/namespace/release-manifest` on both start and resume. For a local source build, use a compatible checkout and `pnpm openmapx backup restore-instance weekly --local-release` on both attempts.

With `--local-release`, a checkout may contain `infra/docker/transitous.lock.json` and `infra/docker/gbfs-catalog.lock.json`. If the backup has a selected catalogue pair, recovery restores that selection even when the checkout defaults are older. It leaves both files unchanged. Repair incomplete or damaged defaults before resuming. If the backup has no selection, keep both files outside the recovery directory so the first start cannot select them.

### If the run stops

If recovery reports conflicting service overrides, keep the host isolated. Check the recorded release, the deployment account's file permissions and any files already present under `infra/docker/overrides/services/`. Save unrelated files separately. Do not substitute files from a different release or edit a restored rule during recovery. If you cannot verify an interrupted restore's files, restart the rebuild in a fresh instance directory.

If a catalogue operation still holds MOTIS, run `openmapx control status`. Confirm that the earlier command has stopped and the operation ID matches the interrupted catalogue initialization before following the printed `openmapx control resolve` command. Never release a running operation's lock.

Correct the reported problem, keep `infra/docker/state/restore-instance.json` intact and run `openmapx backup restore-instance weekly --resume` using the original backup, release and options. A pending rebuild blocks routine starts and standalone erasure replay. If the launcher cannot establish whether the old operation ended, [inspect the operation](../install/upgrading.md#operations-whose-outcome-is-unknown) before following its recovery instruction. To abandon a failed rebuild, keep independent verified backups and start on a fresh host.

## Personal data in backups

The database dump excludes sessions, sign-in proofs, mobile sign-in handoffs, verification tokens, issued OAuth tokens and signing keys. It retains linked-provider tokens encrypted under `BETTER_AUTH_SECRET`. Keep `infra/docker/secrets/secrets-key` unchanged to read vault credentials. It must be a single-link file owned by the deployment user, mode `0444`, with 43 bytes and no newline.

Deletion does not rewrite existing copies. Preserve the latest `infra/docker/state/api/erasure/journal.jsonl` and `infra/docker/secrets/erasure-journal-key` as accounts are erased. Never rotate or discard that key while affected backups exist. Journal compaction can make older snapshots unsafe even if you increase retention later. See [erasure checks](./data-subject-requests.md#user-erasure).

### Manual backup export for a privacy request

Retained backups require [manual case review](./data-subject-requests.md#operator-held-sources). Never restore into production to answer a request.

<details>
<summary>Export from an isolated scratch database on Linux</summary>

Use a trusted, verified, unexpired backup. Run from the instance directory on Linux with Docker Engine. Ensure the scratch container and volume names below are unused. The database uses a private Unix socket without a password. Keep the parent directory at `0700`, disable networking and mount no production credentials, journal or keys. Untrusted database expressions could run as the scratch database superuser.

```bash
SNAPSHOT=infra/docker/backups/weekly
POSTGIS_IMAGE=$(docker inspect --format '{{.Image}}' openmapx-postgis)
SCRATCH=$(mktemp -d)
mkdir "$SCRATCH/socket"
docker run -d --name openmapx-privacy-scratch --network none --shm-size 1g \
  -e POSTGRES_PASSWORD="$(openssl rand -hex 16)" \
  -v openmapx-privacy-scratch-data:/var/lib/postgresql \
  -v "$SCRATCH/socket":/var/run/postgresql \
  "$POSTGIS_IMAGE"
docker exec openmapx-privacy-scratch pg_isready -h 127.0.0.1 -U postgres
```

Repeat the last check until the final server accepts connections. Load the dump without production roles.

```bash
docker exec openmapx-privacy-scratch createdb -U postgres -T template0 openmapx
docker exec -i openmapx-privacy-scratch pg_restore \
  --exit-on-error --no-owner --no-privileges -U postgres -d openmapx < "$SNAPSHOT"/postgis__*.dump
```

In the same shell, change to a [prepared checkout](../developer/development-setup.md) matching the running release. Supply the actual verified IDs in `ACCOUNT_ID` and `CASE_ID`. Set current public `LEGAL_*` values and `RETENTION_BACKUP_DAYS` if different from the snapshot. Never source production secrets.

```bash
pnpm --filter @openmapx/api exec tsx scripts/privacy/export-from-database.ts \
  --socket-dir "$SCRATCH/socket" --database openmapx --user postgres \
  --subject "$ACCOUNT_ID" --case "$CASE_ID" --out "$SCRATCH/backup-export.zip"
```

Review omitted sources. Inspect relevant `ext_<id>` schemas manually and check managed Dawarich in its own scratch database. Send the reviewed response through the agreed channel. Remove the scratch resources, verify the path before deleting the private directory and record the result on the case.

```bash
docker rm -f openmapx-privacy-scratch
docker volume rm openmapx-privacy-scratch-data
printf '%s\n' "$SCRATCH"
```

</details>
