---
impacts: [breaking, migration, security, operator-action]
---

## What changes

Administrators can give an installed runtime provider a dedicated proxy token for approved HTTPS reads. The fresh-install database baseline includes a table for encrypted proxy credentials. A private endpoint requires an explicit list of permitted addresses.

## Who is affected

All pre-beta installations need the new database baseline. Anonymous public reads and same-package services still use the same configuration.

## Required action

Install with an empty database and new storage. Do not reuse a pre-beta database or restore a backup from an earlier baseline. A database installed from a build of December 29, 2026 to January 1, 2027 keeps a trigger function that fails in SQL sessions without `public` in their search path. Install again, or run `ALTER FUNCTION public.openmapx_retire_endpoint_credential() SET search_path = public, pg_temp;` once. For authenticated endpoints, [configure proxy authentication](../docs/docs/guides/openconditions.md#authenticate-a-remote-endpoint). Keep the vault key with the backup. Keep each backup with its matching release.
