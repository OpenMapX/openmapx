---
impacts: [breaking]
---

## What changes

OpenMapX refuses a new migration filename that reuses an applied number, even when the SQL is identical.

## Who is affected

Extension developers who rename or replace migration files between versions.

## Required action

Keep applied filenames and contents unchanged. Put new SQL in the next consecutively numbered file. An older version can still load with a shorter matching sequence.
