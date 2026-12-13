---
impacts: [breaking, migration, security, operator-action]
---

## What changes

Standalone integration installation and removal run on the host. Admin shows the recorded inventory and host commands. The preview, install and remove API operations, generated clients, upload purpose for executable archives and associated jobs are removed. A standalone install commits in the operations agent without waiting for a second request from the operator. Packages still use their own rollback workflow.

## Who is affected

Host operators, administrators and clients that install individual integrations. The database no longer accepts the retired job types or audit actions.

## Required action

Install beta from scratch with an empty database and new instance storage. There is no upgrade or data migration path from pre-beta, including through backup and restore. Do not copy the pre-beta integration store.

Follow the [standalone integration instructions](../docs/docs/administration/community-extensions.md#standalone-integrations) to install each integration from a reviewed source. Verify the archive’s SHA-256 against a trusted value. Restart the API after installation or removal. Check **Admin → Extensions → Local integrations** and the host audit before retrying an interrupted command.
