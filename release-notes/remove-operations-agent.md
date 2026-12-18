---
impacts: [breaking, operator-action]
---

## What changes

The host CLI and host timers run Docker operations. Application services no longer receive the Docker socket or registry credentials. Release manifests now pin the launcher image in `images.cli`. On Data Manager’s `POST /transit/restart-motis` endpoint, a missing receiver returns HTTP 503 with `DATA_RECEIVER_UNAVAILABLE` instead of `OPS_AGENT_UNAVAILABLE`.

## Who is affected

Operators upgrading an installation that runs `openmapx-ops-agent` and anyone automating release installs.

## Required action

Finish any open update using the installed launcher and save a copy. If you return to a release that runs `openmapx-ops-agent`, reinstall its launcher before running `openmapx compose up`. Verify the new release’s `openmapx` asset against `SHA256SUMS` and install it before running `openmapx update check`. Remove `ops-agent` from explicit service lists. Update any scripts that read the release manifest or build the launcher image. Check that the host timers are running.

For a backup from a release that ran `openmapx-ops-agent`, restore with that release’s launcher, then update the restored instance.

The update stops and removes the old container after the new services pass their health checks. On a source checkout with `OPENMAPX_RELEASE=local`, run `pnpm openmapx compose up` to remove it. Keep `infra/docker/state/ops-agent` in place. It holds the active configuration, update records and backup verification history. If the update stops, use `openmapx update status` and the recovery instructions in the upgrading guide.
