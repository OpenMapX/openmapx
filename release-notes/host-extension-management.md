---
impacts: [breaking, migration, security, operator-action]
---

## What changes

Extension package review, install, update, disable, enable, removal and purge move to the host. The seven Admin API operations and their generated clients are removed. A running API container accepts the operator’s local request without a browser session. Each queued change has a host audit entry. The API worker still runs the job.

Admin can still stop a disabled extension’s services. It refuses to start, restart or apply changes to services that need a disabled extension.

Critical advisories warn operators and block affected versions on install, update and enable. The feed no longer shuts down running extensions. The database no longer stores the automatic disable setting or advisory acknowledgements. Local compatibility and integrity checks still apply.

## Who is affected

Host operators, administrators and clients that manage extension packages.

## Required action

Install beta from scratch with an empty database and new instance storage. There is no upgrade or data migration path from pre-beta, including through backup and restore. Pre-beta extension state and audit history do not carry over.

Follow [Install and manage extensions](../docs/docs/administration/community-extensions.md). Replace calls to the retired routes with host commands. Review every install and update and pass the confirmation fingerprint. Keep settings files private and check **Admin → Activity** for completion.

After disabling an extension, [check service selection](../docs/docs/administration/community-extensions.md#disabling-and-enabling) before running `openmapx compose up` on the host. The host can start selected services again.

Act on critical advisories promptly. Disable the affected extension on the host or update to a safe version. Check that the affected code has stopped. If it prevents startup, offline disable can stop the extension's services without the API. Restart the API to unload integration code. Follow [Safe mode and recovery](../docs/docs/administration/safe-mode.md).
