---
impacts: [breaking]
---

## What changes

The claims writers take on services before changing them now live in their own
directory, `infra/docker/state/leases/`, instead of the operations agent's
state. The host CLI and the operations agent open the file as before. Data
Manager mounts this one directory and takes its own claims there instead of
asking the operations agent over HTTP. It can claim only for its own data jobs,
on the services it prepares data for, never as an update or maintenance, and it
changes only claims it owns.

`openmapx control status|clear|resolve` works as before. The audit file stays at
`infra/docker/state/ops-agent/control-audit.jsonl`.

## Who is affected

Every installation. A lease file at the earlier location is not read or
converted.

## Required action

Install fresh, as `update-system-fresh-install.md` describes. No other action is
needed: `openmapx compose render` creates the directory for the deployment
account.
