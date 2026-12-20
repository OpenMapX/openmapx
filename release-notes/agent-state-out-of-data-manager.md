---
impacts: [security]
---

## What changes

The host keeps private records under `infra/docker/state/host/`, outside the dataset directory that Data Manager can write. The API and Traefik mount only the files and directories they need from this store, read-only.

Related fixes:

- The host writes `service-selection.json` and Traefik's `generated-routes.yml` through directories opened without following symlinks, using exclusive temporary files. The Valhalla watchdog writes its own traffic generation manifest and maintenance fence.
- Backups and the data inventory are read from their own directories rather
  than from the checkout root, so a checkout cloned under a umask of `002` no
  longer shows them as unavailable.
- The CLI explains a community repository whose manifests no longer match the
  host's record, and how to recover, instead of printing a stack trace.

## Who is affected

Every Docker deployment.

## Required action

Use fresh storage for pre-beta rebuilds. The host CLI creates these private directories during configuration rendering.
