---
title: Update and roll back
description: Check and apply an OpenMapX release, recover an interrupted update or return to an earlier configuration.
---

# Update and roll back

**Moving from pre-beta to beta requires a [fresh installation](./getting-started.md).** Start with an empty database and new instance storage. There is no upgrade or data migration path from pre-beta. Keep the old instance separate.

Review the release under **Admin → System → Updates**. Run the update and any recovery commands on the host as the instance owner. An application update coordinates the API, web app, Data Manager and Transitous runner. Update [community extensions](../administration/community-extensions.md) and [refresh engine data](./preparing-data.md) separately.

If an update already stopped partway through, [recover the original update](#when-an-update-did-not-complete) before making any other changes.

## 1. Check the release

`2027.1.0-beta.1` is the first beta of the year’s first feature release, and `2027.2.0` is the second feature release of 2027 in any month. Check the release notes for required actions.

The [host timer](../administration/monitoring.md#set-up-the-watchdog-timer) checks the release channel once a day. Under **Admin → System → Updates**, compare the candidate with the running version, read the intervening release notes and check the reported effects on extensions and the database. To check now, run the commands below on the host. A check downloads release metadata and leaves containers running. It works while the API is down and needs no administrator session. Admin shows the result after the next timer run.

```bash
openmapx compose release --status
openmapx update check
```

`update check` prints the checked release, its manifest digest and the running release. If the release cannot be applied, it says why. Otherwise it prints the matching `update apply` command and names anything it could not compare, such as the database schema while PostgreSQL is stopped. The update repeats these checks before it changes anything. If an update is open, it shows how to finish or revert it instead.

The checked release ID and manifest digest identify the candidate. A single image can be shared by multiple releases. The [release selector](./configuration.md#changing-release-selection) controls which candidate the check finds. Changing it leaves the applied images pinned until you update.

- **An intermediate release is required.** Each beta supports the previous published beta. Skip a version only when the target lists your exact release as a tested origin. Set `OPENMAPX_RELEASE` in `infra/docker/.env` to the suggested version including its leading `v`, repeat `openmapx update check` and verify the release ID and digest. Apply that release, verify it and check again for your intended target. Review any settings or flags it warns about.
- **No verified direct upgrade.** If the check cannot identify an intermediate release, leave the current installation intact. Verify the running release and backup. Selecting a registry digest or switching through a development build cannot bypass this check. Use a separate fresh installation to change between development and named releases.
- **The state format is incompatible.** A new state epoch requires a clean installation with an empty database and empty `infra/docker/state`. Keep the existing installation intact. Never delete individual state files to force an upgrade.
- **A PostgreSQL service is held.** Its volume belongs to a different PostgreSQL major version. OpenMapX can update the rest of the stack while keeping that service on its current image. [Read the migration precautions](#postgresql-major-versions).

### Update check

The host timer checks about once a day. **System → Updates** shows recent results and the next check. To stop scheduled registry requests, set `UPDATES_AUTOMATIC_CHECK=false` and [apply the configuration](./configuration.md). Manual checks remain available.

### Extensions a new release cannot run

Named releases report incompatible extensions before you apply. A development build can show compatibility as unknown. Incompatibility does not block the application update. After the update, the API leaves the integrations of an incompatible extension unloaded and raises a critical item under **Needs attention**. Its services keep running and its data, configuration and repositories stay.

Review **Extensions → Installed** after updating. Run `openmapx ext disable <id>` on the host, then install a compatible version or uninstall the extension. See [extensions this version cannot run](../administration/community-extensions.md#extensions-this-version-cannot-run). If `OPENMAPX_ENABLED_SERVICES` includes a disabled service, remove the ID or return control to the saved selection, then run `openmapx compose up`.

## 2. Apply the release

Schedule downtime. Check disk and inode space for Docker, data and state. Allow room for the backup, migrations and approximately twice the size of the selected application images. Review the current configuration and any changes to `infra/docker/.env`.

:::warning[Protect data before updating]

Keep the pre-update backup enabled. It covers **only the OpenMapX database**. A revert discards later database changes and signs everyone out. It leaves other volumes, including managed Dawarich history, as they are. [Create and verify an instance backup](../administration/backup-and-restore.md#creating-a-backup) before upgrading if you need to recover those too. Keep recovery keys and the current erasure journal safe.

:::

OpenMapX downloads and verifies the images, applies pending database migrations and replaces affected containers. The web app can display a maintenance page while the API is down. Follow the command output or run `openmapx update status` on the host.

Avoid `compose release` or updating individual containers as shortcuts. They cannot coordinate a new application release. `compose pull` and `compose up` keep existing release pins.

### Apply from the host

In the instance directory, run `openmapx update check`. Compare the release ID and manifest digest with the release you reviewed. If both match, run the exact apply command it prints. Neither command needs the API or an administrator session.

```bash
openmapx update check
openmapx update apply --release-id CHECKED_ID --digest MANIFEST_SHA256
```

PostgreSQL must be running. The command checks the release against the configured channel and the database schema again. If the channel or its checked release changed, run `openmapx update check` again and review the new result. OpenMapX checks free space, downloads the pinned release images and verifies their repository digests and platform. Under the launcher, the command continues in the candidate release.

Review any compatibility warnings against **Extensions → Installed**. The host can inspect installed files, but may lack information stored by the API. OpenMapX plans the replacement, takes the pre-update backup and applies the release. Wait for active data jobs and offline package builds to finish before applying. OpenMapX itself waits up to a minute for a short one, such as the regular traffic update. OpenMapX pauses new data jobs during preparation. They stay paused until the update ends and the host releases the services. A configuration change during preparation can also stop it. If that happens after a backup, the output names the backup it kept.

`--no-backup` skips the pre-update backup and prevents a revert. Even with this option, OpenMapX waits up to a minute for the backup store before starting the update. If the store is busy, let the current backup operation finish and retry the update.

If the apply ends `contained` or `rolled_back`, fix the reported cause and check again. For an interruption, `partial` or `unknown`, follow [the recovery steps](#when-an-update-did-not-complete). If the output says data links were not applied, run `openmapx data link` once Data Manager answers. Host update attempts are logged in `infra/docker/state/host/control-audit.jsonl`.

### Database migrations apply automatically

Migrations run before the new API starts. Follow the migration phase with `openmapx update status`. Check the job output for progress or lock waits, and `openmapx services logs api --tail 100` for startup errors. A large migration can take hours. Let it finish while it is making progress. A failed migration transaction rolls back. A successful migration has no automatic downgrade.

### PostgreSQL major versions

If a volume contains an incompatible cluster, forcing a new major image onto it could start an empty database beside the original. Back up the entire installation and keep the compatible image available. Follow the [PostgreSQL upgrade procedure](https://www.postgresql.org/docs/current/upgrading.html) for a manual cluster upgrade or logical migration before applying again. OpenMapX checks the volume and releases the hold once the target major is present.

If the check cannot inspect a volume or verify an image, restore access or pull the named retained image and retry. Never remove the data volume to clear a hold.

## 3. Verify the upgrade

Check the completed job, the selected image digests, the running services and the public endpoint. Replace the example hostname.

```bash
openmapx compose release --status
openmapx services status
curl -fsS https://maps.example.org/api/status
```

Compare the running images with the applied configuration in **System → Services**. Resolve unexpected differences and check **Needs attention**. Open the map, search a known address, plan a route and test any local engines you depend on. A successful HTTP response alone can hide a failing provider.

Keep previous images, configuration and backups until the rollback window closes. Even `docker image prune` can remove untagged images needed for recovery. Avoid pruning volumes as part of an upgrade.

## When an update did not complete

Run `openmapx update status`. It works without the API and shows the release, phase, failed service and backup time. It withholds recovery commands while the launcher is running or Docker cannot confirm it stopped. If the attempt recorded a new outcome during that check, read the status again and follow the choices it now offers. Correct the reported cause before continuing. A disconnected terminal or unchanged pins cannot tell you whether the update applied.

| Situation                                                | Action                                                                                                                     |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| The update is still running                              | Follow the `update apply` output. `openmapx update status` shows its phase.                                                |
| It stopped before applying and ended with no open update | If the launcher still holds the services, follow the takeover steps below. Then check the release again.                   |
| An update is open and you want to proceed                | Run `openmapx update finish`. This can migrate the database and replace services.                                          |
| An update is open and you need the previous release      | Run `openmapx update revert`. Check the backup time and any changes to `.env` before confirming.                           |
| A revert has already started                             | Run `openmapx update revert` again. Once database recovery is recorded, retrying skips the restore.                        |
| The state is unreadable or an operation is held          | Restore access to the host state, Docker and database, then [inspect the operation](#operations-whose-outcome-is-unknown). |

Recovery can begin with the API down. If an update is open, choose how to proceed from the table above. Both recovery commands can take over from a stopped launcher. Finishing an open update can commit the new release and rule out a revert.

If `update status` says **no update is open** and a stopped launcher still holds the services, run `openmapx update finish`. If preparation or backup stopped before the update began, this releases the services and reports any backup left behind. Review that backup before starting a new update. If the release was already committed, the command releases the services and tells you whether to run `openmapx data link`. If Docker cannot confirm the launcher stopped, restore Docker access and check again. Never release a running operation.

If a command stopped before recording its launcher or ran outside the launcher, the services can remain locked with no automatic takeover. Run `openmapx control status` and [verify the outcome](#operations-whose-outcome-is-unknown) before resolving the operation.

Recovery needs the original PostGIS database to verify that data jobs are still paused for this update. If replacing PostGIS was interrupted, `update finish` and `update revert` can create a missing PostGIS container from the current configuration or start an existing stopped container without replacing it. They leave a running container alone. If several containers claim the database, check their Compose project, configuration paths and data volumes before intervening. If PostGIS stopped for a different reason, fix the cause and restart the verified container with `docker start CONTAINER_ID`. Check `openmapx update status` again. Never create an empty database or change the data admission record to bypass a refusal.

An open update blocks other host changes. If you skipped the pre-update backup, recover with `openmapx update finish`. A revert requires that backup and matching erasure history. During interrupted recovery, the protected pre-update backup can remain available beyond normal expiry. Resume promptly.

### Operations whose outcome is unknown

Run `openmapx control status` to identify the operation holding a service. Check **Activity**, the live containers, configuration, logs and any running helper before intervening.

Data Manager settles its own interrupted jobs. After a restart it marks such a job as failed, or as cancelled if you had cancelled it, and accepts new ones. While it cannot confirm that the job's work has ended, the job stays under **Needs attention** and blocks other data jobs and updates. After you cancel such a job, the item can be away for up to five minutes. Data Manager tries again about every 10 seconds. Run `openmapx services logs data-manager` to see what it waits for, and make sure that service runs. If the log says that another Data Manager uses this database, find and stop that one. Only one may run per database. If Valhalla reported a failed rebuild and still pauses routing, the job stays open until you have followed [Graph maintenance pauses](../administration/monitoring.md#graph-maintenance-pauses).

Start an interrupted job again if you still need its result. Before you repeat an interrupted rollback of nearby places, check the active generation under **Admin → Data → Search & places → Nearby places**. The rollback may already have taken effect, and a second one switches back.

For a stopped operation whose effect you have verified, record the actual outcome against the **owning** operation key. Use `openmapx control resolve --op OPERATION_KEY --as committed` if it completed or `--as failed` if it did not. Resolving a configuration operation also releases Data Manager's block on new work. If the result is still uncertain, preserve the records and investigate.

Use `openmapx control clear --op OPERATION_KEY` or `openmapx control clear --lock NAME` only after proving the holder is gone. Clearing drops ownership without settling a configuration change. Release operations refuse `control clear`. Use the update recovery commands or follow the `control resolve` instructions for the stopped operation. Data Manager owns its jobs and `control resolve` refuses them. Clearing the lease of a data job only frees its services for host commands. The job stays open until Data Manager has settled it, and Data Manager waits while a host command holds one of those services. Follow the specific recovery message if it cannot settle the job. Never edit locks or database flags by hand.

## Rolling back

After a **completed** update, `openmapx control rollback` prints a plan for the newest retained configuration of an earlier release. Read the plan before running `openmapx control rollback --yes`. This reverts service selection, settings, secrets and routes to the previous configuration. It keeps today's `.env` and file overrides. Check for newly unselected services still running and reapply any intended settings.

Rollback requires a retained release, compatible database and available images. Keep PostGIS running for the schema check. A migration newer than the target release or an incompatible cluster blocks rollback. Prefer fixing forward. If you must return across a schema change, [restore a compatible backup](../administration/backup-and-restore.md#restoring) in a maintenance window, keeping database clients stopped (`--leave-stopped`). Confirm replacement at the terminal or pass `--yes` to `openmapx backup restore <name>` in an unattended recovery. Then follow the rollback plan.

If a rollback changed the selected configuration but did not restart every service, **do not run rollback again**. It could select an even older release. Inspect the failed services, repair the filesystem or image problem, settle the held operation as instructed and run `openmapx compose up`. If service selection publication failed, restore `state/host/service-selection.json` from `state/host/configuration/current/service-selection.json` under `infra/docker/` unless an environment override controls selection.

## Deprecation policy {/* #how-long-renamed-names-keep-working */}

For supported host options, settings and admin API names, the deprecation window lasts at least two named feature releases and six months, whichever is longer. Security changes and incompatible state formats can require exceptions marked as breaking. Experimental interfaces are exempt. Follow warnings before updating again. A release can ignore obsolete stored keys while leaving their values on disk.

## Replacing the openmapx launcher

When a release requests a new launcher interface, print the launcher from the installed release and install it on the host.

```bash
openmapx launcher print > openmapx.new &&
  sudo install -m 0755 openmapx.new /usr/local/bin/openmapx
```
