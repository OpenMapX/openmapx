---
impacts: [breaking, migration, operator-action]
---

## What changes

Releases are now selected by channel and default to `stable` instead of `main`. Release manifests carry required ordering fields (`sourceSequence` and `createdAt`), and the database baseline changed to add the scheduled, copy and verify backup job types.

Compose, whether the CLI, the operations agent or its configuration helper runs it, now reads variables only from `infra/docker/.env`. Shell exports (including `OPENMAPX_RELEASE`), values set on the agent's container, Docker context and TLS variables, and the session variables credential helpers need no longer reach Compose.

## Who is affected

Every existing installation created before this release, especially instances tracking `main` without an explicit `OPENMAPX_RELEASE` setting. A fresh installation also defaults to `stable`, so its release check fails until a stable release is published.

Installations that set stack variables in a shell or on the agent's container, or that use `DOCKER_CONTEXT`, `DOCKER_TLS_VERIFY`/`DOCKER_CERT_PATH` or a Docker credential helper, are affected too.

## Required action

Set `OPENMAPX_RELEASE=main` in `infra/docker/.env` on any instance that tracks development builds, or `OPENMAPX_RELEASE=preview` for named prereleases, because `stable` fails without falling back to a faster channel while no stable release is published. A fresh installation must also set `OPENMAPX_RELEASE` in `infra/docker/.env` until a stable release exists. A value exported only in the shell is ignored by Compose.

Move every other stack variable you set in a shell or on the agent's container into `infra/docker/.env`. Point the Docker client at its daemon with `DOCKER_HOST` and at its configuration with `DOCKER_CONFIG`, the only Docker client settings Compose still receives.

Because release manifests now require ordering fields, an instance updated across this change cannot read its current configuration generation until it commits a new one. A fresh setup avoids this.

The database baseline changed in place to add the new backup job types, with no migration: a database created from the earlier baseline must be recreated with a fresh setup.
