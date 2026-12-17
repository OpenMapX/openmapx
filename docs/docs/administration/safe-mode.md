---
title: Recover from an extension failure
description: Start the API without community code, disable a faulty extension and restore normal service.
---

# Recover from an extension failure

Use safe mode when the API repeatedly stops or freezes after installing or updating a community extension. It skips installed extension code, migrations, scheduled tasks and personal-data handlers. Built-in integrations, accounts and administration remain available. **Extension containers keep running.** If a container itself is the problem, check [Services](../install/managing-services.md).

## Turn safe mode on

From the instance directory, check the last API error, then enable safe mode.

```bash
openmapx services logs api --tail 100
openmapx control safe-mode on
openmapx services status api
```

The host command writes `infra/docker/data/api-runtime/safe-mode.json` before restarting a running API. If it was stopped, run `openmapx services start api`. If another operation holds it, [inspect the operation](../install/upgrading.md#operations-whose-outcome-is-unknown) first. The next start honors the file.

Look for **Safe mode** under **Admin → Integrations**. Settings and credentials remain stored. Pending account erasures wait for the corresponding extension to run again. Review [privacy tasks](./data-subject-requests.md#user-erasure) after recovery.

## Disable an extension without the API

If the API is healthy, run `openmapx ext disable EXTENSION_ID` on the host and wait for the command to finish. If the API is unavailable and PostgreSQL is running, use the offline command below. Replace `EXTENSION_ID` with the installed extension ID. A single extension can contain several integrations, each with a different ID.

```bash
openmapx ext disable EXTENSION_ID --offline
```

The command marks the extension disabled in PostgreSQL and records the change in the audit log. It checks this installation's service records and stops the extension's containers, including newly started services that an interrupted update did not yet record in PostgreSQL. If PostgreSQL is down, recover it first.

If the command reports that services may still be running, check the stack and retry the offline disable. If the records disagree, verify ownership before using `openmapx services stop SERVICE_ID`. If a stop times out, check `openmapx control status` and follow the lease recovery instructions before retrying. A disabled database entry alone does not confirm that the services stopped. Restart a running API with `openmapx services restart api` to unload any integration code still in memory.

Once the API is available, run `openmapx ext recover EXTENSION_ID` to finish applying the disable. Restart each serve-only API process.

## Leave safe mode

Only the host operator can leave safe mode. **Admin → Integrations** shows why it started. Check the API log and disable or fix the suspected extension first. Loading it again could stop the API.

If `OPENMAPX_SAFE_MODE=1` forces safe mode, remove the override from `infra/docker/.env`. Check that disabled services are no longer selected before running `openmapx compose up` to recreate the API with the changed environment. Starting the whole stack can restart a stopped service that is still selected.

If the operator or repeated crashes put the API in safe mode, run this command from the instance directory.

```bash
openmapx control safe-mode off
```

The command clears the crash count and restarts a running API. If the API was stopped, run `openmapx services start api`. The host records the change in `infra/docker/state/ops-agent/control-audit.jsonl`.

Check the API logs and **Integrations**. **Extension disabled** means the operator disabled its parent. **Not compatible** requires a compatible version. **Failed to load** can indicate a code, migration or database error. Fix the failure and reload. After resolving the problem, run `openmapx ext enable EXTENSION_ID` on the host and check **Extensions → Installed**.

## Automatic safe mode

Three unrequested stops within ten minutes after installed code starts loading can put the next API start into safe mode. Inspect **Needs attention** and the API log. Power loss, out-of-memory kills and failures outside the suspected extension can count too. Requested stops and failures before installed code starts loading do not count.

The API tracks starts in `infra/docker/data/api-runtime/boot-marker.json`. Check permissions if it reports that the marker cannot be written.

### Event-loop watchdog

The API can exit when its event loop stops responding for 30 seconds, or at least 60 seconds during extension startup. Look for `event loop blocked` in its logs. A debugger or running Node as the container's first process disables this watchdog.

To change the threshold, set `OPENMAPX_EVENT_LOOP_WATCHDOG_MS` in `infra/docker/.env` and run `openmapx compose up`. The minimum positive threshold is five seconds. Zero disables both phases. This is separate from the [service watchdog](./monitoring.md#watchdog).
