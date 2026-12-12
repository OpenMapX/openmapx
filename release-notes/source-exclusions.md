---
impacts: [security]
---

## What changes

The road-event server cache respects changes to source exclusions, including the sources behind routing evidence.

When a settings refresh fails, the API keeps both newly saved restrictions and earlier exclusions until it can confirm the current policy.

## Who is affected

Operators who restrict data sources by licence class.

## Required action

None. Existing browser responses expire on their normal schedule.
