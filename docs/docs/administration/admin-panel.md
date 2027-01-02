---
title: Find an admin task
description: Use the admin panel, locate a setting or service, and understand when you need shell access.
---

# Find an admin task

Sign in with an [administrator account](./users-and-access.md#the-first-admin) and open `/admin`. Start at **Overview → Needs attention** for failures or missing credentials. Open **Search administration** with **Ctrl+K** or **Cmd+K**. Try `SMTP` to find the mail server field or `audit log` to open the corresponding Activity tab. Search takes you to the control without changing anything.

## Where to go

| Task                                                                                                  | Menu                                |
| ----------------------------------------------------------------------------------------------------- | ----------------------------------- |
| [Inspect a failed job or review logs](./monitoring.md)                                                | **Activity**                        |
| [See service health and settings](../install/managing-services.md)                                    | **System → Services**               |
| [Check the domain or service selection](../install/configuration.md#changing-the-domain)              | **System → Deployment**             |
| [Check a release](../install/upgrading.md) or [check backups](./backup-and-restore.md)                | **System → Updates** or **Backups** |
| [Collect a diagnostic report](./monitoring.md#health-page-and-the-report)                             | **System → Health**                 |
| [Prepare regional data](../install/preparing-data.md) or [check coverage](./coverage-freshness.md)    | **Data**                            |
| [Choose OpenConditions feeds or enter their credentials](../guides/openconditions.md#check-the-feeds) | **Data → OpenConditions**           |
| [Choose a provider or set a key](./integrations-administration.md)                                    | **Integrations**                    |
| [Restrict outgoing queries or sources](./integrations-administration.md#data-use-policy)              | **Settings → Data use**             |
| [Review third-party code or services](./community-extensions.md)                                      | **Extensions**                      |
| [Manage an account or revoke a session](./users-and-access.md)                                        | **Users**                           |
| [Process a request or set retention](./data-subject-requests.md)                                      | **Privacy**                         |
| Configure authentication, email, the map or [notifications](./monitoring.md#notifications)            | **Settings**                        |

On small screens, open the menu at the top left. In a long list, open **Filters** to narrow the results. Select a status count in **Integrations** to see matching providers.

Select the draft count in the top bar to return to an unfinished setting or integration. Save each form before leaving or reloading. **Discard all drafts** asks for confirmation and also clears drafts whose editor is no longer available.

When an action queues a job, open it in **Activity** and wait for its result. If your connection drops, look up the original job before trying again.

## Clear stale cached results

If a result persists after a provider change, open **System → Cache**. Prefer clearing the affected namespace. To narrow it further, enter a pattern starting with `int:` or `cache:` (up to 256 characters) and choose **Preview pattern**. The count can change during the scan. Verify the pattern before choosing **Clear previewed pattern**. **Clear all** covers OpenMapX cache prefixes only. It leaves sessions, jobs and other applications' keys alone.

## Host CLI access

On hosted deployments, **System** offers Cache and [Configuration transfer](./integrations-administration.md#portable-configuration-and-protected-credentials), and **Data** offers Transit and Coverage & freshness. Contact the operator for host actions.

For a self-hosted instance, keep shell access for initial setup, account recovery, interrupted updates and destructive shutdowns. The [host CLI](../developer/cli-reference.md) runs from the instance directory. Its `users` commands access PostgreSQL through Docker.

The [update commands](../install/upgrading.md#2-apply-the-release) run on the host without an administrator session. Commands that call the admin API, including online `ext` commands, require a signed-in administrator. Use a private `--session-file` and the exact HTTPS API origin. The CLI refuses redirects. Treat the file like a password and remove it after use. See [Administrator session](../developer/cli-reference.md#administrator-session).
