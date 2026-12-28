---
impacts: [breaking]
---

## What changes

The administration overview counts every session that has not expired. Before, it
counted only the sign-ins of the last 24 hours. In the response of
`GET /api/admin/overview`, the field `users.active24h` is now called
`users.activeSessions`.

## Who is affected

Scripts and monitoring that read `users.active24h`. The built-in overview uses
the new field.

## Required action

Read `users.activeSessions` instead. The number can change, because sessions
that began earlier now count and expired ones no longer do. Check alerts that
compare it with a limit. The number of sign-ins in the last 24 hours is no
longer available there. Nothing else is required, and no data changes.
