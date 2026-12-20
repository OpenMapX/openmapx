---
impacts: [breaking, operator-action]
---

## What changes

Data Manager and CLI cleanup read and write the same versioned dataset inventory. An unreadable or unsupported inventory blocks changes.

## Who is affected

Operators with existing development data.

## Required action

Start with a clean inventory on a new installation. For a damaged installation preserve the file and restore a matching data backup before retrying.
