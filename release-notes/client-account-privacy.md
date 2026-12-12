---
impacts: [security]
---

## What changes

Personal Timeline requests check the expected account. Saved label selections stay out of automatic map links and close when the session changes. Android Auto checks destination ownership before retaining saved data. Clearing recent map data invalidates snapshots across tabs and removes cached URL metadata. Account deletion waits for worker cleanup and reports incomplete local deletion.

## Who is affected

People who use shared browsers, switch accounts, retain recent map data or use Android Auto.

## Required action

No migration is required. Older phone shells receive empty destination lists while saved data is unavailable. Update the shell to retain confirmed same-account destinations during loading.
