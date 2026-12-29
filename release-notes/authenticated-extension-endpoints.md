---
impacts: [migration, security]
---

## What changes

Administrators can give an installed runtime provider a dedicated proxy token for approved HTTPS reads. A database migration creates the encrypted host credential table. A private endpoint requires an explicit list of permitted addresses.

## Who is affected

Operators who use a remote service such as OpenConditions behind an authenticated reverse proxy. Existing public and same-package service configurations keep working.

## Required action

No configuration change is required for existing installations. Before opting in, upgrade all API workers and [configure proxy authentication](../docs/docs/administration/community-extensions.md#authenticate-a-remote-endpoint). Keep the vault key with the backup. Remove version 2 declarations before downgrading so older workers can still read the other entries.
