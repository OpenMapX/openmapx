---
impacts: [breaking, migration, operator-action]
---

## What changes

Only an operator on the host can select, apply, finish or revert a release or recreate services to match the applied configuration. Admin shows status, compatibility, the backup name and time, and the next host command. **Check now** and diagnostics remain available when the respective checks can run.

- The admin API and SDK no longer expose the apply, finish, revert and converge operations. Platform settings no longer accept a release selector or an update request.
- An interrupted update stays open. Other host changes are refused until the operator finishes the update or returns to the previous release. Diagnostics remain available.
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
it stays on. The service is released at the first update after
its volume holds a cluster of the new major: upgrade the cluster by hand (dump
and restore, or `pg_upgrade`) after a full backup. When the check cannot read a
volume, for example because the new image lacks `timeout`, `find` or `head`,
the update fails with "could not inspect the database volume of <service>:
<reason>".

The operations agent image pins its Docker Compose version. Service drift
compares each container's Compose configuration hash with the hash this Compose
computes, so a release that changes the Compose version says so in its notes:
after it, services can read as drifted once until a converge recreates them.

`update finish` and `update revert` can recover host updates with the API and operations agent down. If a stopped launcher holds the services during preparation or after a commit, run `openmapx update status` and follow the instructions for taking over with `openmapx update finish`. Check any retained backup and follow instructions for applying data links.

`openmapx system update` is replaced by the `openmapx update` command group:

- Run `openmapx update check` on the host. It checks the configured release channel even when the API is down. Remove `--session-file`, `--api-origin` and `--allow-loopback-http` from scripts that check for updates. The check reports any known refusal or interrupted update before suggesting an apply command.
- Run `openmapx update apply --release-id ID --digest SHA256` on the host. It checks the selected release and image platform, takes the pre-update backup and applies the update. Skipping the backup with `--no-backup` prevents a revert. Remove `--session-file`, `--receipt`, `--resume`, `--api-origin` and `--allow-loopback-http` from apply scripts. After an interruption check `openmapx update status` and `openmapx control status`. Host attempts are logged in `infra/docker/state/ops-agent/control-audit.jsonl`.
- `update status`, `update finish` and `update revert [--yes]` show an update
  that stopped part way and finish it or return to the previous release from
  the host, without the API. `control status` names an open update.

`openmapx system converge` runs on the host without an administrator session. It applies the current generation’s data links before recreating eligible services whose containers differ from that configuration. It uses local images, leaves missing, stopped, paused or unreadable services alone and identifies protected images. Repeat the command if it deferred Data Manager while recreating other services.

The API checks for a new release by itself once a day: the operations agent
pulls one small manifest image of the configured channel from the configured
release registry. **Check for updates daily** (`updates.automaticCheck`, or
`UPDATES_AUTOMATIC_CHECK=false` in `infra/docker/.env`) turns it off; **Check
now** still works.

If you chose a channel in Admin, set `OPENMAPX_RELEASE` in the host's `infra/docker/.env` before updating. The host ignores the previous Admin selection and defaults to `stable` when the variable is absent. **Admin → System → Updates** shows the channel, the last and next checks, the candidate and any refusal, release notes, database impact, drift, environment changes and update progress. Check the release ID and digest on the host before continuing.

Update receipts are gone: `update apply` no longer takes `--receipt` or
`--resume`, and receipts written by an earlier CLI can be removed.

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

The database migration removes the `system.revert` and `system.converge` job types and the `system.update`, `system.update.finish`, `system.revert` and `system.converge` audit actions. Existing rows with those types or actions prevent the migration from running. Use a fresh database for the pre-beta installation. Release checks and scheduled backups each have their own slot and can run alongside each other.

## Who is affected

Pre-beta operators, administrators and scripts that use the release selector, administrator update actions, session-based update commands or update receipts. Check runbooks that depend on the pre-update backup to restore volumes, or make other host changes while an update is open.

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

Replace `openmapx system update` with `openmapx update check` followed by the `openmapx update apply` command it prints. Review the release ID and manifest digest before applying.

When an update stops part way, use `openmapx update finish` or `openmapx update revert` on the host before making other host changes.

Runbooks that check out the older release's source before `control rollback`,
or the applied release's source after an update, can drop that step. After a
`control rollback` whose recreate failed, settle it with the
`openmapx control resolve` command it prints before starting the remaining
services.
