---
impacts: [breaking, migration, security, operator-action]
---

## What changes

Administrators can give an installed runtime provider a dedicated proxy token for approved HTTPS reads. The fresh-install database baseline includes a table for encrypted proxy credentials. A private endpoint requires an explicit list of permitted addresses.

## Who is affected

All pre-beta installations need the new database baseline. Anonymous public reads and same-package services still use the same configuration.

## Required action

Install with an empty database and new storage. Do not reuse a pre-beta database or restore a backup from an earlier baseline. For authenticated endpoints, [configure proxy authentication](../docs/docs/administration/community-extensions.md#authenticate-a-remote-endpoint). Keep the vault key with the backup. Keep each backup with its matching release.
