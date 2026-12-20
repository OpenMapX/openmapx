---
impacts: [operator-action]
---

## What changes

`openmapx data clean all` removes producer and consumer files for all data types declared in service manifests. It preserves the erasure journal, API runtime state, retained generations, transit slots and unrelated files.

## Who is affected

Operators and scripts that use the host CLI to clean local data.

## Required action

Review scripts that assume cleanup empties the data directory. Verify backups and stop affected consumers before cleanup. Restore the required data and configuration and sync hardlinks before restarting consumers.
