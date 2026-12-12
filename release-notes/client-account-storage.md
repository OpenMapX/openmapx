---
impacts: [security]
---

## What changes

Saved places follow the active account when sessions change. Saved places, sharing and garage requests check for account changes across tabs. Offline account edits fail immediately, and switching sessions stops outstanding import retries. Recent map storage excludes personal writes and directions that can use live traffic or closures.

## Who is affected

People who change accounts on one device or use recent map storage.

## Required action

No operator action is required. The browser discards the previous recent query snapshot automatically. Reopen places online to cache them again. Downloaded offline areas are unchanged.
