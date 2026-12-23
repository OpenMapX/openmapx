---
impacts: [breaking, security, operator-action]
---

## What changes

The `openmapx` launcher runs the image an instance names with access to Docker. When root runs it, an instance found from the working directory must now belong to root or to the account that called `sudo`. The launcher refuses any other instance unless `OPENMAPX_ROOT_DIR` names it.

## Who is affected

Hosts where root runs `openmapx` for an instance of another account, for example from a system timer without `User=`. Running it as the instance's owner is unchanged.

## Required action

[Replace the launcher](../docs/docs/install/upgrading.md#replacing-the-openmapx-launcher) on each host. Run scheduled commands as the instance's owner, or set `OPENMAPX_ROOT_DIR` to the instance directory.
