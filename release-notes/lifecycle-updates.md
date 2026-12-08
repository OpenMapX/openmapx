---
impacts: [breaking, migration, operator-action]
---

## What changes

An update that stops part way now stays open until it is finished or the
instance returns to the previous release:

- While an update is open, the API refuses every other host change an
  administrator asks for (service starts, stops and restarts, configuration
  applies, extension changes, backup operations, another update) with a
  sentence that names the open update, and the operations agent refuses
  configuration maintenance. Collecting diagnostics stays allowed.
- **Admin → System → Updates** shows the open update and offers to finish it
  or return to the previous release, restoring its pre-update backup. The
  return names the backup and its time and asks for the typed confirmation
  `REVERT OPENMAPX`.
- The web container has its own health check (`/healthz`) that answers while
  the API is stopped, and open tabs switch to a maintenance page that shows the
  update's state until the API is back.

`openmapx system update` is replaced by the `openmapx update` command group:

- `update check` runs the admin panel's update check through the API and prints
  the release it found and the `update apply` command for it.
- `update apply` takes the options `system update` took (`--release-id`,
  `--digest`, `--session-file`, `--receipt`, `--no-backup`, `--resume`,
  `--api-origin`). It sends the checked release to the admin panel's update
  job, which takes the pre-update backup itself; `--no-backup` declines it, as
  in the admin panel. The command no longer takes a backup of its own or sends
  its own preview and apply, so its receipt holds one request. The API answers
  a resumed request with the job the first one started and refuses the
  receipt's key with another request.
- `update status`, `update finish` and `update revert [--yes]` show an update
  that stopped part way and finish it or return to the previous release from
  the host, without the API. `control status` names an open update.

`openmapx system converge` (and `POST /api/admin/system/converge`) applies the
current configuration without changes and recreates the services whose
container drifted from it, including ones caught restarting. It starts no
service without a container or with a stopped one, recreates none whose drift
cannot be read, and names each of them with its reason. A drifted data-manager
waits while other services drift: run the converge again to recreate it. It
also applies the data links an earlier update still owes, which `update finish`
names when it leaves them owed.

The API checks for a new release by itself once a day: the operations agent
pulls one small manifest image of the configured channel from the configured
release registry. **Check for updates daily** (`updates.automaticCheck`, or
`UPDATES_AUTOMATIC_CHECK=false` in `infra/docker/.env`) turns it off; **Check
now** still works.

**Admin → System → Updates** chooses the release channel from `stable`,
`preview` and `main`, or an exact version or digest, and shows the last and
next check with the last success and failure, the candidate's relation to the
running release or why it cannot be applied, its impacts, whether it migrates
the database, links to the release notes in between, the services that differ
from their configuration with **Apply**, whether `.env` changed since the last
apply, the steps of a running update and each update's outcome.

A receipt written by `system update` of an earlier release cannot be resumed:
`update apply --resume` refuses it as written by an earlier CLI.

The database baseline changed in place, with no migration: it adds the job
types `system.revert` and `system.converge` to the job table and its
maintenance slot, and the audit actions `system.revert`,
`system.update.finish` and `system.converge`, the table
`platform_update_check` and the setting key `updates.automaticCheck`.

## Who is affected

Every installation created before this release, because of the baseline
change. Operators and scripts that run `openmapx system update`, operators who
hold an unfinished `system update` receipt, and operators whose runbooks expect
other host changes to run while an update is unfinished.

## Required action

A database created from the earlier baseline must be recreated with a fresh
setup.

Replace `openmapx system update` with `openmapx update apply` in scripts and
runbooks; the options are the same. Finish any interrupted `system update`
with the release that started it before upgrading the CLI, or inspect Activity
and start again with `update apply` and a new receipt.

When an update stops part way, finish it or return to the previous release
(in the admin panel, or with `openmapx update finish` or `update revert` on the
host) before making other host changes.
