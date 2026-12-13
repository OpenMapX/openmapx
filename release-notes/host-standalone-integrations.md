---
impacts: [breaking, migration, security, operator-action]
---

## What changes

Standalone integration installation and removal run on the host. Admin shows the recorded inventory and host commands. The preview, install and remove API operations, generated clients, upload purpose for executable archives and associated jobs are removed. A standalone install commits in the operations agent without waiting for a second request from the operator. Packages still use their own rollback workflow.

## Who is affected

Host operators, administrators and clients that install individual integrations. The database migration removes the retired job types and audit actions. Existing rows with those values prevent migration. This pre-beta change requires a fresh database in that case.

## Required action

Follow the [standalone integration instructions](../docs/docs/administration/community-extensions.md#standalone-integrations). Review the code and verify the checksum before installing an archive. Restart the API after installation or removal. Check the inventory before retrying an interrupted command.
