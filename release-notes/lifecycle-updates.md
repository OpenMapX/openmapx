---
impacts: [breaking, operator-action]
---

## What changes

`openmapx system update` is replaced by the `openmapx update` command group:

- `update check` runs the admin panel's update check through the API and prints
  the release it found and the `update apply` command for it.
- `update apply` takes the options `system update` took (`--release-id`,
  `--digest`, `--session-file`, `--receipt`, `--no-backup`, `--resume`,
  `--api-origin`). It sends the checked release to the admin panel's update
  job, which takes the pre-update backup itself; `--no-backup` declines it, as
  in the admin panel. The command no longer takes a backup of its own or sends
  its own preview and apply, so its receipt holds one request.
- `update status`, `update finish` and `update revert [--yes]` show an update
  that stopped part way and finish it or return to the previous release from
  the host, without the API. `control status` names an open update.

A receipt written by `system update` of an earlier release cannot be resumed:
`update apply --resume` refuses it as written by an earlier CLI.

## Who is affected

Operators and scripts that run `openmapx system update`, and operators who
hold an unfinished `system update` receipt.

## Required action

Replace `openmapx system update` with `openmapx update apply` in scripts and
runbooks; the options are the same. Finish any interrupted `system update`
with the release that started it before upgrading the CLI, or inspect Activity
and start again with `update apply` and a new receipt.
