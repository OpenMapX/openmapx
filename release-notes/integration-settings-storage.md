---
impacts: [breaking, operator-action]
---

## What changes

Deployment files and recovery kits no longer contain a second copy of resolved integration settings. The API uses the OpenMapX database, the secrets vault and configured overrides. The configuration protocol has changed.

## Who is affected

Operators of pre-beta instances and anyone testing backup and recovery.

## Required action

Start with a fresh installation and matching versions of the API, operations agent and CLI. Do not mix versions or resume an earlier configuration change. To recover settings on this version, restore the OpenMapX database with its matching secrets key and reinstate any file or environment overrides.
