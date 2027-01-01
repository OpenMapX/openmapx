---
title: Rebuild on a new host
description: Recover a lost OpenMapX installation from an encrypted instance backup and check it before returning it to service.
---

# Rebuild on a new host

Use this procedure if you lost your server, configuration or keys, or to rehearse recovery on an isolated machine. If the original host and keys are intact, [restore the affected data in place](./backup-and-restore.md#restoring).

You need an unexpired **instance** backup, its age private key and access to the recorded release and extension images. A services-only backup lacks the recovery kit and installed extensions. Pre-beta data cannot migrate to beta. [Install beta separately](../install/getting-started.md).

:::warning[Isolate the replacement host first]

The rebuild starts services with the original instance ID, settings and credentials. Block public traffic and access from the restored services to the live backup target. Restrict Admin and CLI access to the recovery team. A test instance could send requests to production systems or delete real backups. Keep it isolated, including outbound connections to those systems.

:::

## Prepare an empty instance

On a [fresh server](../install/requirements.md), [install the launcher](../install/getting-started.md#1-install-the-launcher). Stop before guided setup. As the deployment account in the new private instance directory, run the following commands.

```bash
openmapx init . --no-env
mkdir -m 700 restore
```

Leave service overrides and transit configuration empty. Do not copy catalogue lock files, render the configuration or start services. Existing OpenMapX containers, volumes or a generated secrets key block recovery.

## Import the data and the latest erasure journal

Check **every** backup target for the newest instance backup. Retrieve that backup even if you intend to restore an older one. OpenMapX needs the newest journal to remove accounts erased after the snapshot you choose. It cannot replay requests that never reached that copy. Resolve gaps in coverage before exposing data.

Use your storage provider's tools to retrieve each encrypted payload and its matching `.omxbackup.json` sidecar into `restore/`. Keep the original filenames. A standalone export or download may have no sidecar. Import only trusted files. Encryption and checksums alone cannot identify the author of a replacement archive.

Temporarily put the matching age identity in the private instance directory. Substitute each real filename, then verify the name printed by the import in place of `weekly`.

```bash
openmapx backup import restore/INSTANCE.weekly.omxbackup.age --identity openmapx-backup-key.txt
openmapx backup verify weekly
```

For managed copies, require `Sidecar verified`. Run `openmapx backup list --json` and check the release and integrity result for **each** backup. Re-import any missing or damaged newer kit. Remove the temporary key copy after import and protect the decrypted local backups.

## Restore the selected backup

The launcher uses the backup's release from `ghcr.io/openmapx/release-manifest`. Independently verify another repository before passing `--release-repository registry/namespace/release-manifest` on both start and resume.

<details>
<summary>Recover a locally built release</summary>

Use a compatible source checkout and run `pnpm openmapx backup restore-instance weekly --local-release`. Keep that option if you resume.

When the backup includes a selected transit catalogue pair, recovery uses it and leaves the checkout's `infra/docker/transitous.lock.json` and `infra/docker/gbfs-catalog.lock.json` unchanged. Repair incomplete or damaged defaults before resuming. Without a saved selection, keep both files outside the recovery directory so the first start cannot select them.

</details>

Restoring the database ends link and list sharing and clears stored provider approvals. The rebuild also clears provider approvals from the recovery kit's `.env` when writing the new host file. Provider choices and credentials can still be present.

Replace `weekly` with the backup whose **data** you want. Check outbound access first. Data Manager can [request Wikidata on startup](../install/configuration.md#notable-places-for-search).

```bash
openmapx backup restore-instance weekly
```

If a newer local backup supplies the journal, confirm the prompt only after checking all targets. The keys must match and journal coverage must reach back to the snapshot. If the selected backup is already the newest here, the CLI can proceed without asking.

OpenMapX restores configuration, keys and extension records, recreates database roles, loads the data and starts services. **Read the final checks even if the command succeeds.** A completed rebuild can report failed health checks or missing engine data.

## Before reopening the site

**Verify erasures while the replacement is still isolated.** Compare completed privacy requests with the newest available journal, including requests made since the last copy. Check that erased accounts remain absent. Resolve any gaps before reopening. Replay deletes OpenMapX users. Check [pending extension erasures and separately deleted Dawarich history](./data-subject-requests.md#external-systems) as well.

1. **Check access.** [Check sharing and provider permissions](./backup-and-restore.md#check-sharing-and-providers-after-recovery) before allowing traffic. If you use OpenConditions, [repeat later decisions](./backup-and-restore.md#repeat-later-decisions) and release it. Review restored service overrides, credentials and proxy rules. Replace retired passwords and apply changes. For [Traefik basic authentication](../guides/supporting-infrastructure.md#check-the-routes), confirm a private window asks for credentials, current ones work and old ones fail.
2. **Check encryption.** The restored `infra/docker/.env` can include revoked recipients. The import key does not set future recipients. [Correct `BACKUP_RECIPIENTS`](./backup-and-restore.md#encryption) or clear it to block transfers. Run `openmapx services recover-due` to publish the instance ID and policy. Test a new export with a current identity before allowing downloads or off-host copies.
3. **Check retention.** Review [backup schedules and copy limits](./backup-and-restore.md#scheduled-backups) and [maximum age](./backup-and-restore.md#count-retention) before reconnecting storage. On the replacement host only, set up the [watchdog timer](./monitoring.md#set-up-the-watchdog-timer) and [backup timer](./backup-and-restore.md#set-up-the-host-timer).
4. **Restore coverage.** Check feed edits and catalogue versions. Recover private files before the next transit build. Use `openmapx data status` to identify [missing engine data](../install/preparing-data.md) and [rebuild search and place indexes](./backup-and-restore.md#rebuild-search-and-place-data).
5. Run `openmapx check` and resolve failures. On the replacement host, update DNS, check HTTPS and test a fresh sign-in.

## If the run stops

Keep the host isolated and preserve `infra/docker/state/restore-instance.json`. A pending rebuild blocks routine starts and standalone erasure replay.

- **Service overrides conflict.** Check the release, file permissions and existing files under `infra/docker/overrides/services/`. Save unrelated files separately. Do not edit a restored rule or substitute one from another release. If you cannot verify the files, start again with an empty instance on a fresh host.
- **MOTIS is busy.** Check `openmapx control status`. Before following the printed `control resolve` command, confirm the operation ID matches the interrupted catalogue initialization and the process has stopped.
- **The previous launcher may still be running.** [Inspect the operation](../install/upgrading.md#operations-whose-outcome-is-unknown). Never release a running operation's lock.

**If you found a newer journal after recovery files were installed, stop.** A resumed run skips completed steps. Importing another backup at this point cannot replace the installed journal on resume. Start again on a fresh host with the complete set of backups.

After correcting the error, resume with the original name, release and options. If the command stopped before creating the progress file, start again without `--resume`.

```bash
openmapx backup restore-instance weekly --resume
```

To abandon a failed rebuild, keep independent verified copies of the backups and start on a fresh host.
