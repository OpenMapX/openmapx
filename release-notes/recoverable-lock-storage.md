---
impacts: [operator-action]
---

## What changes

OpenMapX uses a hard link to publish a complete lock record in one step. If the filesystem cannot create the link, the operation stops before it changes the protected data.

## Who is affected

Operators who store instance state or local backups on filesystems that restrict hard links.

## Required action

Before upgrading, check that the instance owner can create hard links within each of the state and backup directories. If either filesystem does not support them, use storage that does. Existing backups and lock records need no conversion.
