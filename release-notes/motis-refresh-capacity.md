---
impacts: [breaking, operator-action]
---

## What changes

The MOTIS capacity check estimates free space for the next build and checks the staged files again before import. The transit profile and preflight responses no longer include `retentionGenerations`. The setting affected the estimate only. Existing rollback data stays in place.

## Who is affected

Operators running local MOTIS and clients reading the transit operations policy.

## Required action

Update the API, Data Manager and web app together. Remove `MOTIS_RETENTION_GENERATIONS` from the host configuration and stop reading `retentionGenerations` in clients. Use `MOTIS_FREE_DISK_BYTES` only to set a lower ceiling on available space. Review the sync preview before the next refresh.
