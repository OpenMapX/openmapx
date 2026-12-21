---
impacts: [breaking, operator-action]
---

## What changes

Data refresh follows the applied service selection. MOTIS promotion can interrupt transit, so the host update requires explicit permission. Valhalla restarts reuse an existing graph. A new graph requires approval. Admin refresh clients must confirm a current preview.

## Who is affected

Operators running local data services, scripts that use `openmapx data update` and clients calling the Admin refresh endpoint.

## Required action

Before upgrading, check `openmapx control status` and finish or resolve outstanding work. Stop older Valhalla containers before changing street links. Upgrade the CLI and services together, apply the configuration again, and recreate Valhalla with the new supervisor. Keep a backup of the graph before approving a replacement. A failed in-place build may require a restore or a fresh build.

Review `openmapx data update --preview`. Stop affected build consumers, schedule any timetable interruption and add `--allow-transit-restart` when needed. Use `openmapx data activate-valhalla` to review and approve a separate routing build. Check the serving engines afterwards.

For Admin update requests, submit the original fields with `preview.update.digest` as `previewDigest` and `preview.update.confirmationToken` as `confirmationToken`. Confirm within 30 minutes. Retry the same request after a lost reply. Preview again after a conflict or to start another job. Pending version 1 refreshes can only be observed. Resolve them before running a new refresh or downgrading.
