---
impacts: [operator-action]
---

## What changes

The API accepts `OPENMAPX_API_SERVE_ONLY=1`. An API process started with it
serves requests but does not run the background work: it does not recover
jobs, task runs or extension changes an earlier process left unfinished, does
not run admin jobs or integrations' scheduled tasks, and starts none of the
periodic checks, backup ticks, retention, privacy, reminder or mail loops. A
job one of its requests queues is picked up within a few seconds by the API
process that runs the background work. Its live job progress stream answers
`503`, so the administration polls the job instead.

Unset or `0` keeps today's behaviour: one API process does both. Any other
value refuses the start.

## Who is affected

Only an installation that runs a second API process against the same
database. A single-host installation is unchanged.

## Required action

None for a single-host installation. To add a process that only serves
requests, set `OPENMAPX_API_SERVE_ONLY=1` for that process alone, and keep
exactly one API process on the database without it. Each process keeps its
own rate limits, and an integration reload applies only in the process that
runs it.
