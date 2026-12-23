---
impacts: [breaking, security, operator-action]
---

## What changes

The `openmapx` launcher runs the image an instance names with access to Docker. When root runs it without naming an instance, the directory it takes from the working directory must now belong to root or to the account that called `sudo`, and must not be writable by everyone. The launcher refuses any other directory unless `OPENMAPX_ROOT_DIR` names it.

## Who is affected

Hosts where root runs `openmapx` for an instance of another account, for example from a system timer without `User=`, or in a directory everyone can write to. Running it as the instance's owner is unchanged.

## Required action

[Replace the launcher](../docs/docs/install/upgrading.md#replacing-the-openmapx-launcher) on each host. Run scheduled commands as the instance's owner, or set `OPENMAPX_ROOT_DIR` to the instance directory.
