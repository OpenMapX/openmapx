---
impacts: [breaking, migration]
---

## What changes

**Structured checks.** `openmapx check --json` prints the checks as one JSON
document, `{"checks": [...]}`, on a single stdout line. Each check has an `id`
(`env.owner`, `env.mode`, `deployment.state`, `service-files`,
`integrations.unloaded`, `deployment.user`, and per service
`service.state:<id>`, `service.health:<id>`, `service.probe:<id>` and
`logging:<id>`, per filesystem `storage:<filesystem>`), an optional `service`,
a `status` (`pass`, `warn` or `fail`) and a `message` of at most 500
characters. It exits 0 whatever the checks found and 2 when the stack's
containers cannot be listed. `openmapx check` without `--json` prints its table
and exits as before, and now also reports the free space and inodes of the
data, backups, state and Docker filesystems and running containers that log
with `json-file` without `max-size`, as warnings (⚠).

The operations agent's `system.diagnostics` now runs `openmapx check --json`
and returns those checks, each message redacted, instead of an empty list; the
result holds up to 1,024 checks. **Run diagnostics** shows the warnings and
errors as its log; the information lines are in the checks.

`openmapx backup restore-instance` runs the checks in its own process in its
last step and records the ids of the failed checks in
`infra/docker/state/restore-instance.json`, or a one-line reason when they
could not run. The step still never refuses.

## Who is affected

Scripts that read `system.diagnostics` results or parse the output of
`openmapx check`. An API of an earlier release refuses the new result (check
ids now name their subject after a colon), so diagnostics run while only the
agent is updated fail until the API is updated too; a release update updates
both.

## Required action

None. Scripts that parse `openmapx check` output should switch to
`openmapx check --json` and read the document instead of the exit code.
