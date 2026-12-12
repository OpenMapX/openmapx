---
title: Update and roll back
description: Check and apply an OpenMapX release, recover an interrupted update or return to an earlier configuration.
---

# Update and roll back

Use **Admin → System → Updates** for an installed instance. An application update coordinates the API, web app, Data Manager, operations agent and Transitous runner. Update [community extensions](../administration/community-extensions.md) and [refresh engine data](./preparing-data.md) separately.

If an update already stopped partway through, [recover the original update](#when-an-update-did-not-complete) before making any other changes.

## 1. Check the release

Choose **Check now**. Compare the candidate with the running version, read the intervening release notes and check the reported effects on extensions and the database. A check downloads release metadata and leaves containers running. From the host you can also inspect the applied release and check the configured candidate.

```bash
openmapx compose release --status
openmapx compose release --check
```

The checked release ID and manifest digest identify the candidate. A single image can be shared by multiple releases. The [release selector](./configuration.md#changing-release-selection) controls which candidate the check finds. Changing it leaves the applied images pinned until you update.

- **An intermediate release is required.** Install the release named by the check first. Review any settings or flags it warns about.
- **The state format is incompatible.** A new state epoch requires a clean installation with an empty database and empty `infra/docker/state`. Keep the existing installation intact. Never delete individual state files to force an upgrade.
- **A PostgreSQL service is held.** Its volume belongs to a different PostgreSQL major version. OpenMapX can update the rest of the stack while keeping that service on its current image. [Read the migration precautions](#postgresql-major-versions).

### Update check

The API checks about once a day. **System → Updates** shows recent results and the next check. To stop scheduled registry requests, set `UPDATES_AUTOMATIC_CHECK=false` and [apply the configuration](./configuration.md). Manual checks remain available.

### Extensions a new release cannot run

Named releases report incompatible extensions before you apply. A development build can show compatibility as unknown. Incompatibility does not block the application update. OpenMapX disables incompatible extensions, removes their service containers and keeps their data, configuration and repositories.

Review **Extensions → Installed** after updating. Install a compatible version or uninstall the extension. A rollback can still leave it disabled. If `OPENMAPX_ENABLED_SERVICES` includes a disabled service, remove the ID or return control to the saved selection, then run `openmapx compose up` to recreate the operations agent.

## 2. Apply the release

Schedule downtime. Check disk and inode space for Docker, data and state. Allow room for the backup, migrations and approximately twice the size of the selected application images. Review the current configuration and any changes to `infra/docker/.env`.

:::warning[Protect data before updating]

Keep the pre-update backup enabled. It covers **only the OpenMapX database**. A revert discards later database changes and signs everyone out. It leaves other volumes, including managed Dawarich history, as they are. [Create and verify an instance backup](../administration/backup-and-restore.md#creating-a-backup) before upgrading if you need to recover those too. Keep recovery keys and the current erasure journal safe.

:::

Apply the checked candidate under **System → Updates**. Follow the original job in **Activity**. OpenMapX downloads and verifies images before maintenance, then applies pending database migrations and replaces affected containers. The web app can display a maintenance page while the API is down. Check `openmapx update status` on the host if the browser disconnects.

Avoid `compose release` or updating individual containers as shortcuts. They cannot coordinate a new application release. `compose pull` and `compose up` keep existing release pins.

### Apply from a shell

Use this route if the admin panel is unavailable but the API works. Start in the instance directory as its owner. Keep credentials and the resumable receipt in a private directory visible to the launcher.

```bash
mkdir -m 700 update-work
```

Create `update-work/admin-session` with mode `0600` and one link, owned by this user. Supply only your signed-in administrator's `better-auth.session_token=…` cookie or its `__Secure-` variant. Keep it out of shell history, logs and support reports. The session needs at least two minutes remaining. Requests use the exact `https://DOMAIN` origin or an explicit `--api-origin` and refuse redirects.

```bash
openmapx update check --session-file update-work/admin-session
```

Use the ID and digest printed by the check. Choose a new receipt path for each update.

```bash
openmapx update apply --release-id CHECKED_ID --digest MANIFEST_SHA256 \
  --session-file update-work/admin-session --receipt update-work/update.json
```

If the response is lost, repeat that exact command with `--resume` and the same receipt. A fresh session for the same administrator works if the first expires. Keep the same backup choice. `--no-backup` prevents an update revert. Preserve the receipt until you verify the outcome, then remove the session file.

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

Run `openmapx update status`. It works without the API and shows the release, phase, failed service, recovery choices and backup time. Check the original job and correct the reported cause. A disconnected browser, a prepared directory or unchanged pins cannot tell you whether the update applied.

| Situation                                                | Action                                                                                                                             |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| The update is still running                              | Observe the original job. If you lost a CLI response, resume the same receipt.                                                     |
| It stopped before applying and ended with no open update | Fix the reported problem and start a fresh check.                                                                                  |
| An update is open and you want to proceed                | Choose **Finish update** or run `openmapx update finish`. This can interrupt data jobs, migrate the database and replace services. |
| An update is open and you need the previous release      | Review **Return to** or run `openmapx update revert`. Check the backup time and any changes to `.env` before confirming.           |
| A revert has already started                             | Continue that revert. Once database recovery is recorded, retrying continues without restoring the same dump again.                |
| The state is unreadable or an operation is held          | Restore access to the agent, Docker and database, then [inspect the operation](#operations-whose-outcome-is-unknown).              |

An open update blocks unrelated configuration changes. If you skipped the pre-update backup, recover with **Finish update**. A revert requires that backup and matching erasure history. During interrupted recovery, the protected pre-update backup can remain available beyond normal expiry. Resume promptly.

### Operations whose outcome is unknown

Run `openmapx control status` to identify the operation holding a service. Check **Activity**, the live containers, configuration, logs and any running helper before intervening. Wait for Data Manager to settle its own interrupted jobs. If it cannot reach the agent, restore communication first.

For a stopped operation whose effect you have verified, record the actual outcome against the **owning** operation key. Use `openmapx control resolve --op OPERATION_KEY --as committed` if it completed or `--as failed` if it did not. Resolving a configuration operation also releases Data Manager's block on new work. If the result is still uncertain, preserve the records and investigate.

Use `openmapx control clear --op OPERATION_KEY` or `openmapx control clear --lock NAME` only after proving the holder is gone. Clearing drops ownership without settling a configuration change. Data Manager owns its jobs and refuses manual resolution. Follow the specific recovery message if it cannot settle them. Never edit locks or database flags by hand.

## Rolling back

After a **completed** update, `openmapx control rollback` prints a plan for the newest retained configuration of an earlier release. Read the plan before running `openmapx control rollback --yes`. This reverts service selection, settings, secrets and routes to the previous configuration. It keeps today's `.env` and file overrides. Check for newly unselected services still running and reapply any intended settings.

Rollback requires a retained release, compatible database and available images. Keep PostGIS running for the schema check. A migration newer than the target release or an incompatible cluster blocks rollback. Prefer fixing forward. If you must return across a schema change, [restore a compatible backup](../administration/backup-and-restore.md#restoring) in a maintenance window, keeping database clients stopped (`--leave-stopped`), then follow the rollback plan.

If a rollback changed the selected configuration but did not restart every service, **do not run rollback again**. It could select an even older release. Inspect the failed services, repair the filesystem or image problem, settle the held operation as instructed and run `openmapx compose up`. If service selection publication failed, restore `state/ops-agent/service-selection.json` from `state/ops-agent/configuration/current/service-selection.json` under `infra/docker/` unless an environment override controls selection.

## Deprecation policy {/* #how-long-renamed-names-keep-working */}

For supported host options, settings and admin API names, the deprecation window lasts at least two named minor releases and six months, whichever is longer. Security changes and incompatible state formats can require exceptions marked as breaking. Experimental interfaces are exempt. Follow warnings before updating again. A release can ignore obsolete stored keys while leaving their values on disk.

## Replacing the openmapx launcher

When a release requests a new launcher interface, print the launcher from the installed release and install it on the host.

```bash
openmapx launcher print > openmapx.new &&
  sudo install -m 0755 openmapx.new /usr/local/bin/openmapx
```
