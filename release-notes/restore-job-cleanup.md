---
impacts: [migration, security]
---

## What changes

Restoring a backup closes unfinished administrative jobs and discards abandoned operations so they no longer block account deletion or job cleanup. A database migration removes the unused Data Manager column `job.execution_agent_operations`.

## Who is affected

Administrators restoring a backup taken while work was in progress.

## Required action

No manual migration is required. The API applies the schema change on startup. Review failed jobs in Activity after a restore. OpenMapX does not replay interrupted work.
