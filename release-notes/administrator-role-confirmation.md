---
impacts: [breaking, migration, security, operator-action]
---

## What changes

Giving or removing the administrator role needs a new administrator sign-in, as setting another account's password does. New accounts always start as users. **Create User** no longer offers a role.

The audit log also records new, changed and deleted sign-in clients, replaced client secrets and MOTIS restarts requested in the admin area. It never holds a secret.

The initial database schema is generated again with these values.

## Who is affected

Administrators, clients of the account administration API and everyone with a database from an earlier unreleased build.

## Required action

Rebuild pre-beta databases from an empty database. An existing one cannot be upgraded in place. New installations need no extra step.

To create an administrator, create the account and then change its role. API clients must stop sending `role` when they create an account, and must complete the sign-in confirmation for a role change and send its result in the `x-openmapx-reauth-challenge` header.
