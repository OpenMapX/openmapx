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

- On the host, every command that changes the configuration or what an update
  returns to (`compose render`, `up`, `pull` and `release`, `control rollback`,
  `services enable`, `disable`, `start`, `update`, `build` and `build-all`,
  `integrations install` and `remove`, `data import`, `update` and `link`,
  `backup restore`, `delete` and `prune`) is refused while an update runs or
  is open, and while the update records cannot be read, naming
  `openmapx update status`, `update finish` and `update revert`.

The pre-update backup an update takes now holds only the PostgreSQL database,
and `update revert` restores only the database. The volumes of other services,
such as Dawarich's, keep what they held when the update stopped; take a full
`openmapx backup create` before the update when you need to return them too.

An update is refused before it starts when the host lacks room: when the free
space of the `docker`, `data` or `state` filesystem cannot be read, when one of
them has less than 3% of its size (or 10 GiB, when that is less) or less than
3% of its inodes free, or when `docker` has less free space than twice the size
of the images the running release's selected services run. The refusal names
the filesystems and amounts.

An update holds a PostgreSQL service at the image it runs when its new image
is of another PostgreSQL major than the cluster in its volume, since that image
would start a new, empty cluster beside it. The rest of the update proceeds,
and **Admin → System → Updates** names the service, both majors and the image
it stays on. The service is released at the first update or **Apply** after
its volume holds a cluster of the new major: upgrade the cluster by hand (dump
and restore, or `pg_upgrade`) after a full backup. When the check cannot read a
volume, for example because the new image lacks `timeout`, `find` or `head`,
the update fails with "could not inspect the database volume of <service>:
<reason>".

The operations agent image pins its Docker Compose version. Service drift
compares each container's Compose configuration hash with the hash this Compose
computes, so a release that changes the Compose version says so in its notes:
after it, services can read as drifted once until a converge recreates them.

`update finish` and `update revert` start the operations agent when its
container exists but is not running, as they already did when it was missing,
and stop waiting, with the lease and its `openmapx control resolve` command,
when a lease of the update stays held ten minutes after its last helper ended.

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

`openmapx control rollback` no longer renders and needs no checkout of the
older release. It makes the newest retained configuration of an older release
current again, which restores its service selection and Traefik routes and
leaves override files as they are, after pulling the images of that
configuration the host lacks. It then recreates every service whose container
differs from it, the operations agent first, from the images already on the
host. It never goes forward to a newer release, for example after a revert, and
warns with the variable names when `.env` changed since that configuration.
When a recreate fails, it still recreates the rest and keeps the services held
until `openmapx control resolve` settles it.

Host renders no longer compare the checkout's built-in service files with the
pinned release's and no longer refuse on a difference; `openmapx check` no
longer reports one. An upgrade is check, apply (with its backup) and verify,
with no checkout step afterwards. The installation and upgrade guides now use
the `openmapx` launcher and `openmapx init` in an instance directory;
`pnpm openmapx` stays the way to run the CLI from a development checkout.

The upgrading guide now states how long renamed names keep working: a renamed
or removed environment variable, setting key, built-in service configuration
key, host CLI command or flag, admin API route or request field keeps working
for at least two named minor releases and six months, whichever is longer, and
the release that removes it raises the upgrade floor to the release that
introduced its replacement.

The database baseline changed in place, with no migration: it adds the job
types `system.revert` and `system.converge` to the job table and its
maintenance slot, and the audit actions `system.revert`,
`system.update.finish` and `system.converge`, the table
`platform_update_check` and the setting key `updates.automaticCheck`.

## Who is affected

Every installation created before this release, because of the baseline
change. Operators and scripts that run `openmapx system update`, operators who
hold an unfinished `system update` receipt, operators whose runbooks expect
other host changes to run while an update is unfinished, operators who rely on
the pre-update backup for volumes other than the database, and hosts that run
the CLI from a checkout with `pnpm openmapx`.

## Required action

A database created from the earlier baseline must be recreated with a fresh
setup.

Install the `openmapx` launcher on each host before running `openmapx`
commands of this release: download the `openmapx` asset and `SHA256SUMS` from
this release's GitHub release page, check it with
`sha256sum --check --ignore-missing SHA256SUMS`, and install it with
`sudo install -m 0755 openmapx /usr/local/bin/openmapx`. Run it from the
instance directory, the directory that holds `infra/docker` (an existing
checkout's root), or name that directory with `OPENMAPX_ROOT_DIR`. Later
releases replace it with
`openmapx launcher print > openmapx.new && sudo install -m 0755 openmapx.new /usr/local/bin/openmapx`.

Take a full `openmapx backup create` before an update when you need to be able
to return volumes other than the database.

Replace `openmapx system update` with `openmapx update apply` in scripts and
runbooks; the options are the same. Finish any interrupted `system update`
with the release that started it before upgrading the CLI, or inspect Activity
and start again with `update apply` and a new receipt.

When an update stops part way, finish it or return to the previous release
(in the admin panel, or with `openmapx update finish` or `update revert` on the
host) before making other host changes.

Runbooks that check out the older release's source before `control rollback`,
or the applied release's source after an update, can drop that step. After a
`control rollback` whose recreate failed, settle it with the
`openmapx control resolve` command it prints before starting the remaining
services.
