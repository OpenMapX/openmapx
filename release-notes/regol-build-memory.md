---
impacts: [operator-action]
---

## What changes

regol-server 0.2.0 rebuilds the index on upgrade while serving the existing one. The default threshold for spilling to disk drops from 60% to 25% of the container memory limit. A high override can cause the builder to run out of memory.

## Who is affected

Operators running the built-in regol-server, especially those who set a custom build threshold.

## Required action

Before upgrading, check for `SERVICE_REGOL_SERVER_REGOL_BUILD_MEMORY_MIB` in `infra/docker/.env`. Remove it to use the new default or verify that the container has enough memory for the override. Allow at least 2.5 times the extract size in free space for the rebuild, plus space for temporary files.
