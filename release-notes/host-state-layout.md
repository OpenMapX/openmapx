---
impacts: [breaking, security, operator-action]
---

## What changes

The launcher reads `infra/docker/state/host/configuration/current/cli-image`. The host keeps configuration, installed extensions, update records and backup checks under `infra/docker/state/host/`. The API writes its erasure journal under `infra/docker/state/api/erasure/` and its safe mode and crash records under `infra/docker/state/api/runtime/`. Data Manager’s writable dataset mount no longer includes either directory.

## Who is affected

Operators of pre-beta instances and anyone maintaining host backup or monitoring scripts.

## Required action

Rebuild pre-beta instances from an empty database and fresh storage with the new launcher. Keep the previous instance separate. There is no in-place conversion. Update scripts to use the new paths and protect the latest erasure journal and its matching key separately from dataset backups.
