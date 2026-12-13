---
impacts: [breaking, operator-action]
---

## What changes

Changing a service binding now takes effect in the API. Configuration transfer recovery no longer copies integration values into a host file. The admin API reports whether the saved change is active, pending or failed. Integration receipts no longer include `hostApply`. The `database` field is always `retained` and the optional `reason` is either `integration_disabled` or `reload_failed`. Setting or removing a binding returns HTTP 409 if the integration fails to start and the change is refused.

## Who is affected

Instance operators, administrators who choose services for integrations and authors of clients that read administrative responses.

## Required action

Start with matching API, CLI and operations agent versions on a fresh pre-beta installation. Regenerate clients from the current OpenAPI document. Check **Saved** and **Active** after changing a binding. If a reload fails after saving, correct the cause and apply the saved binding again.
