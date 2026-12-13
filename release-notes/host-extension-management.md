---
impacts: [breaking, migration, security, operator-action]
---

## What changes

Extension package review, install, update, disable, enable, removal and purge move to the host. The seven Admin API operations and their generated clients are removed. A running API container accepts the operator’s local request without a browser session. Each queued change has a host audit entry. The API worker still runs the job.

Critical advisories warn operators and block affected versions on install, update and enable. The feed no longer shuts down running extensions. The migration removes the obsolete automatic disable setting and stored advisory acknowledgements. It preserves extension state and audit history. Local compatibility and integrity checks still apply.

## Who is affected

Host operators, administrators and clients that manage extension packages.

## Required action

Follow [Install and manage extensions](../docs/docs/administration/community-extensions.md). Replace calls to the retired routes with host commands. Review every install and update and pass the confirmation fingerprint. Keep settings files private and check **Admin → Activity** for completion.

Act on critical advisories promptly. Disable the affected extension on the host or update to a safe version. Check that the affected code has stopped. If it prevents startup, offline disable can stop the extension's services without the API. Restart the API to unload integration code. Follow [Safe mode and recovery](../docs/docs/administration/safe-mode.md).
