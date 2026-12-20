---
impacts: [breaking, operator-action]
---

## What changes

Host update and control records now identify only the processes that can run operations. The host CLI records its own update plan and lease.

## Who is affected

Operators reusing a development instance created before the first release.

## Required action

Finish or recover any interrupted work with the original checkout before rebuilding from an empty instance. Keep backups and recovery material outside the instance. Do not copy old update or lease records into the new installation.
