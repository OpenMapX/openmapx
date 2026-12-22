---
impacts: [operator-action]
---

## What changes

regol-server 0.3.0 and geors use upstream regol 0.6.0. On upgrade, regol-server rebuilds its database while serving the existing one. On Linux amd64, geors now runs from a prebuilt image. It no longer downloads Rust dependencies or compiles the server at startup. It still rebuilds the address index when the database changes.

## Who is affected

Operators running regol-server, including those using it with geors.

## Required action

Before upgrading, allow at least 2.5 times the extract size in free space for the database rebuild, plus space for temporary files. If you run geors, allow the host to pull the pinned public image from `ghcr.io/openmapx/geors` and leave room for a second address index and temporary files. Keep the existing data directories. Wait for regol-server to finish rebuilding before restarting geors to avoid building indexes for both database versions. Place lookups through geors may be unavailable until its index is ready.
