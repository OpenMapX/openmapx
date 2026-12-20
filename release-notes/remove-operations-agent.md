---
impacts: [breaking, operator-action]
---

## What changes

The host CLI and host timers run Docker operations. Application services no longer receive the Docker socket or registry credentials. Release manifests now pin the launcher image in `images.cli`. On Data Manager’s `POST /transit/restart-motis` endpoint, a missing receiver returns HTTP 503 with `DATA_RECEIVER_UNAVAILABLE` instead of `OPS_AGENT_UNAVAILABLE`.

## Who is affected

Operators of pre-beta instances and anyone automating release installs.

## Required action

Rebuild pre-beta instances with an empty database and fresh storage. There is no in-place update or conversion of pre-beta backups. Keep the old instance separate. Verify the new release’s `openmapx` asset against `SHA256SUMS`, install it and check that the host timers are running. Remove `ops-agent` from explicit service lists and use `images.cli` in release automation.
