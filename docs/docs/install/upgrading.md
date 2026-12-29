---
title: Update and roll back
description: Check and apply an OpenMapX release, recover an interrupted update or return to an earlier configuration.
---

# Update and roll back

If an update stopped partway through, [check its status](#when-an-update-did-not-complete) before changing anything. To undo a completed update, [review the rollback plan](#rolling-back).

Run commands on the host from the instance directory as its owner. You can update or recover without the API or an administrator session. Update [extensions](../administration/community-extensions.md) and [engine data](./preparing-data.md) separately.

**Pre-beta installations require a [fresh beta installation](./getting-started.md).** Keep the old instance separate. There is no migration path for its database or state.

## 1. Check the release

```bash
openmapx compose release --status
openmapx update check
```

Read the result even if the command succeeds. A successful check can report that the release is already running, that it cannot be applied or that PostgreSQL was unavailable for the schema check. Checking downloads metadata and leaves containers running.

Compare the running release and candidate in **Admin → System → Updates**. Review the intervening release notes, database changes and [extension compatibility](#extensions-a-new-release-cannot-run). The [release selector](./configuration.md#changing-release-selection) determines the candidate. Changing it leaves the current images pinned.

## 2. Apply the release

Schedule downtime. Check disk and inode space for Docker, data and state. Allow room for the backup, migrations and approximately twice the size of the selected application images. Review `infra/docker/.env`. Keep PostgreSQL running and wait for active data jobs and offline package builds to finish.

:::warning[Protect data before updating]

Keep the pre-update backup enabled. It covers **only the OpenMapX database**. Reverting discards later database changes, signs everyone out and [resets sharing and stored provider approvals](../administration/backup-and-restore.md#check-sharing-and-providers-after-recovery). Check provider overrides in `infra/docker/.env` before confirming a revert. Other volumes, including managed Dawarich history, stay as they are. [Create and verify an instance backup](../administration/backup-and-restore.md#creating-a-backup) for full recovery. Protect the current erasure journal and keys.

:::

### Apply from the host

Run the exact `update apply` command printed by `openmapx update check`. The two placeholders below must match the release ID and manifest digest you reviewed. If the check or channel changed, check again.

```bash
openmapx update apply --release-id CHECKED_ID --digest MANIFEST_SHA256
```

OpenMapX checks the database, verifies the pinned images and platform, then continues in the candidate release under the launcher. It pauses new data jobs, takes the pre-update backup, applies migrations and replaces affected containers. The web app can display a maintenance page during this time.

Follow the output or run `openmapx update status`. If the command reports `partial` or `unknown`, or you lose the connection, [inspect the update](#when-an-update-did-not-complete). For `contained` or `rolled_back`, fix the reported cause and check again.

### Database migrations apply automatically

Migrations run before the new API starts. Follow the phase with `openmapx update status`. Check the job output for progress or lock waits and `openmapx services logs api --tail 100` for startup errors. A large migration can take hours. Let it finish while it makes progress. A failed migration transaction rolls back. Successful migrations have no automatic downgrade.

## 3. Verify the upgrade

Confirm the update ended `committed`. If the output says data links were not applied, run `openmapx data link` once Data Manager answers. Replace the example hostname below.

```bash
openmapx compose release --status
openmapx services status
openmapx check
curl -fsS https://maps.example.org/api/status
```

Compare running images with the applied configuration in **System → Services**. Resolve unexpected differences and check **Needs attention**. A [status response](../administration/monitoring.md#external-uptime-check) can return HTTP 200 while PostgreSQL is down. Open the map, search a known address, plan a route and test local engines.

Keep previous images, configuration and backups until the rollback window closes. Even `docker image prune` can remove untagged images needed for recovery. Avoid pruning volumes.

## Release checks and compatibility

### Update check

The [watchdog timer](../administration/monitoring.md#set-up-the-watchdog-timer) normally checks the channel once a day and publishes the latest host status to **System → Updates**. To stop scheduled registry checks, set `UPDATES_AUTOMATIC_CHECK=false` in `infra/docker/.env` and [apply the configuration](./configuration.md). Manual checks remain available.

- **An intermediate release is required.** Each beta supports the previous published beta. Skip a version only when the target lists your exact release as a tested origin. Set `OPENMAPX_RELEASE` to the suggested version including its leading `v`. Check, apply and verify that version before selecting the intended target again.
- **No verified direct upgrade.** Keep the installation intact. Verify the running release and backup. A registry digest or development build cannot bypass the check. Use a separate fresh installation to switch between development and named releases.
- **Incompatible state format.** A new state epoch requires a clean installation with an empty database and empty `infra/docker/state`. Never delete individual files to force an upgrade.
- **A PostgreSQL service is held.** Read the [migration precautions](#postgresql-major-versions) before changing its image.

`compose pull` and `compose up` keep release pins. Neither `compose release` nor replacing individual containers coordinates an application upgrade.

### Extensions a new release cannot run

Named releases report incompatible extensions before applying. Development builds can report unknown compatibility. Review host warnings against **Extensions → Installed** because the host may lack information stored by the API.

An incompatible extension does not block the update. The API skips its integrations and raises a critical item under **Needs attention**. Its services keep running. Data, configuration and repositories remain.

Run `openmapx ext disable <id>` with the extension ID, then [update or uninstall the extension](../administration/community-extensions.md#extensions-this-version-cannot-run). If `OPENMAPX_ENABLED_SERVICES` includes a disabled service, remove the ID or return control to the saved selection before running `openmapx compose up`.

### PostgreSQL major versions

An existing cluster can keep a service on its current major version while the rest of the stack updates. Forcing a newer image onto the volume could start an empty database beside the original. Back up the entire installation and keep the compatible image available.

Follow the [PostgreSQL upgrade procedure](https://www.postgresql.org/docs/current/upgrading.html) for a manual cluster upgrade or logical migration before applying again. OpenMapX checks the volume and releases the hold once the target major is present.

If the check cannot inspect a volume or verify an image, restore access or pull the named retained image and retry. Never remove the data volume to clear a hold.

## When an update did not complete

Run `openmapx update status`. Check the phase, failed service, backup time and available commands. A disconnected terminal or unchanged pins cannot tell you whether the update applied. Host attempts are logged in `infra/docker/state/host/control-audit.jsonl`.

| Result                                                            | Next step                                                                                                                         |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| The launcher is still running or Docker cannot confirm it stopped | Wait or restore Docker access, then check status again.                                                                           |
| The update is open and you want to proceed                        | Fix the error and run `openmapx update finish`. It can migrate the database and commit the release, closing the option to revert. |
| The update is open and you need the previous release              | If offered, run `openmapx update revert`. Check the backup time and changes to `.env` before confirming.                          |
| A revert has already started                                      | Repeat `openmapx update revert`. Once database recovery is recorded, it skips the restore.                                        |
| No update is open but a stopped launcher holds services           | Follow the [takeover instructions](#if-services-remain-held).                                                                     |
| The state is unreadable or another operation holds services       | Restore host, Docker and database access, then [inspect the operation](#operations-whose-outcome-is-unknown).                     |

An open update blocks conflicting changes and keeps new data jobs paused until the host releases the services. A revert requires the pre-update backup and matching erasure history. The protected backup can remain available beyond expiry during interrupted recovery. Resume promptly. With `--no-backup`, only `update finish` can complete the update.

### If services remain held

Both recovery commands can take over from a stopped launcher. If status changes during inspection, check again and follow the current instructions. **Never release a running operation.**

If status says **No update is open** but still reports a stopped launcher holding services, run `openmapx update finish`. It releases the services and reports any backup left behind or data links to apply. Review that backup before starting a new update.

<details>
<summary>If preparation stopped before the update began</summary>

The host waits up to a minute for short data jobs such as traffic refreshes and for the backup store, even with `--no-backup`. Let competing work finish. If configuration changed during preparation, review the new settings and any backup the command kept, then repeat the release check.

</details>

<details>
<summary>If recovery cannot reach PostGIS</summary>

Recovery needs the original database to check that data jobs are still paused for this update. After an interrupted PostGIS replacement, `update finish` and `update revert` can recreate a missing container from the current configuration or start a stopped one. They leave running containers alone.

If several containers claim the database, verify their Compose projects, configuration paths and data volumes. If the server stopped for another reason, fix the cause. Run `docker start CONTAINER_ID` with the verified container ID and check update status again. Never create an empty database or change the data admission record to bypass a refusal.

</details>

### Operations whose outcome is unknown

Run `openmapx control status` to identify the owning operation. Check **Activity**, containers, configuration, logs and any running helper. If the outcome is uncertain, preserve the records and investigate. Never edit locks or database flags by hand.

**Host operations.** A command outside the launcher or one interrupted before recording its launcher can leave a lock without automatic takeover. Only after verifying the process has stopped and checking its effects, use the **owner's** operation key in `openmapx control resolve --op OPERATION_KEY --as committed` for completed work, or `--as failed` otherwise. Resolving a configuration change also releases Data Manager's block on new work.

`openmapx control clear --op OPERATION_KEY` or `openmapx control clear --lock NAME` drops ownership without settling a configuration change. Use only after proving the holder is gone. Release operations refuse `control clear`. Follow the update recovery commands or the specific `control resolve` instruction.

**Data Manager jobs.** Data Manager settles its own jobs, so `control resolve` refuses them. After a restart it marks interrupted jobs failed or cancelled. While it cannot confirm work has ended, **Needs attention** warns that new jobs and updates are blocked. The warning can disappear for up to five minutes after cancellation.

1. Check that Data Manager is running and inspect `openmapx services logs data-manager`. Recovery retries about every 10 seconds. If another Data Manager is using this database, identify and stop that one. Only one may run per database.
2. Follow the recovery message if the job stays open. Clearing its lease only frees services for host commands. Recovery waits while a host command holds those services. For a failed Valhalla rebuild that still pauses routing, follow [Graph maintenance pauses](../administration/monitoring.md#graph-maintenance-pauses).
3. Restart a failed job if you still need its result. Before repeating a nearby places rollback, check the active generation in **Admin → Data → Search & places → Nearby places**. Repeating a completed rollback switches back.

## Rolling back

After a **completed** update, run `openmapx control rollback` to preview the newest retained configuration of an earlier release. Keep PostGIS running for the schema check. You need compatible data and available images.

If the plan is correct, `openmapx control rollback --yes` reverts service selection, settings, secrets and routes. It keeps today's `.env`, file overrides and database. Check for newly unselected services still running and reapply intended settings.

- **Incompatible application schema.** Prefer fixing the current release. If you must restore only the OpenMapX database from a compatible instance backup, schedule downtime and follow [Restore on this host](../administration/backup-and-restore.md#restoring). **You lose changes since the snapshot.** Pass `--services postgis --stop-running --leave-stopped` to `openmapx backup restore <name>` so unrelated volumes stay intact and database clients stay offline. Confirm at the terminal or use `--yes` only for a reviewed unattended restore. Then follow the rollback plan.
- **Incompatible PostgreSQL cluster.** [Check the database major version](#postgresql-major-versions). Restoring an application schema cannot change a volume's PostgreSQL major version.
- **Configuration changed but services failed to restart.** Do not run rollback again. It could select an even older release. Inspect failed services, repair filesystem or image problems, settle the held operation as instructed and run `openmapx compose up`.
- **Service selection failed to publish.** Unless an environment override controls selection, restore `state/host/service-selection.json` from `state/host/configuration/current/service-selection.json` under `infra/docker/`.

## Deprecation policy {/* #how-long-renamed-names-keep-working */}

Supported host options, settings and admin API names remain deprecated for at least two named feature releases and six months, whichever is longer. Security changes and incompatible state formats can require exceptions marked as breaking. Experimental interfaces are exempt. Follow warnings before updating again. A release can ignore obsolete stored keys while leaving their values on disk.

## Replacing the openmapx launcher

When a release requests a new launcher interface, print the launcher from the installed release and install it on the host.

```bash
openmapx launcher print > openmapx.new &&
  sudo install -m 0755 openmapx.new /usr/local/bin/openmapx
```
