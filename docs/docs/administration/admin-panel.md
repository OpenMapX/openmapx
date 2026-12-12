---
title: Admin panel
description: Access the administration panel and choose the tools for your operator task.
sidebar_position: 1
---

# Admin panel

Open `/admin` after signing in with an administrator account. Use it to manage
users, integrations, extensions, services and privacy requests.

For a new deployment, [create and promote the first
administrator](./users-and-access.md#the-first-admin), then configure email and
review the instance settings.

## How access works

The browser checks the session before rendering administration pages. The API
enforces permissions separately:

| Role    | Access                                                                      |
| ------- | --------------------------------------------------------------------------- |
| `user`  | Personal account features; no administration pages                          |
| `admin` | Full administration, including privacy casework, privacy setup and accounts |

See [Users and access](./users-and-access.md) for assigning roles and
[Data-subject requests](./data-subject-requests.md) for privacy work.

### Host CLI access

Every admin API request needs a signed-in administrator's session. No address,
header or token stands in for one, so a host command that calls the admin API
(`openmapx update check`, `update apply` and the `ext` commands) acts as the operator's
own administrator session. It reads that session's Better Auth cookie from a
private file passed with `--session-file` and sends it only to the exact HTTPS
API origin (`https://DOMAIN`, or `--api-origin`), refusing redirects. Every
action is attributed to that administrator in the audit log.

The `openmapx users` recovery commands use Docker and PostgreSQL directly;
they do not call the admin API.

## Self-hosted vs. hosted

Host-operation topics in System appear for self-hosted or unknown deployments.
Explicitly hosted deployments retain Cache and Configuration transfer, while direct
entry into host topics shows an availability explanation. On a deployment without that control plane, use
the host's deployment tooling for container operations. Docker sockets and
registry credentials belong to the operations agent.

## The sections

### Overview

Start with **Needs attention**. Expand a warning for context and follow its link
to the affected service or task. The instance summary links to accounts,
integrations and, where available, services. Missing credentials link directly
to the provider. Open a running job to inspect its progress or use **Activity**
for logs and the audit history. The public health snapshot is at `/status`.

### Users

Search accounts, edit names and roles, inspect or revoke sessions, ban users,
send password-reset email and impersonate an account for support. See
[Users and access](./users-and-access.md).

### Integrations

Enable features, edit non-secret configuration, set credentials, select
capability bindings and run health checks. See
[Integrations administration](./integrations-administration.md).

### Extensions

Use **Browse**, **Installed**, **Sources** and **Local integrations** to inspect and manage community
integrations, services and bundles. Review the exact service commit, effective
host ports, grants, backend/browser code and required settings before confirming.
Integration code has full access to the instance and its users' data. A verified catalog entry is
not a security audit. See [Community extensions](./community-extensions.md).

### System

System groups operational topics without mixing them into application Settings:

- **Services:** searchable inventory, configuration, credentials, logs and service actions. Bulk controls appear after selecting targets; presets change action targets only. Build All reviews a captured service list.
- **Deployment:** persistent service roots and their required dependencies, domain, ACME contact and default region. Compose preview and stack actions are in a disclosure.
- **Updates:** release selector, checked image updates and update progress.
- **Backups:** create, inspect, restore and delete snapshots, with backup retention in the same topic.
- **Health:** storage, structured checks and a filtered diagnostics report with a preview and download.
- **Cache:** inspect and clear application caches.
- **Configuration transfer:** configuration migration export and import, and protected credential transfer.

Services, Deployment, Updates, Backups and Health require self-hosted control. Cache and Configuration transfer remain available to hosted administrators.

Release checks do not download application images. Updates can create a pre-update database backup, replace the operations agent and checkpoint progress before replacing the API. Diagnostics runs independently of updates, backups and data jobs. Only one diagnostics job may be active at a time; a conflicting request names that job. Inspect the original job before retrying an interrupted or unknown outcome. On Health, **Run checks** collects structured checks and **Create report** also collects the report. The preview lists section availability, omissions and the services whose logs are included. Reports are filtered for secrets and personal data; read them before sharing. Downloads are audited. Check and update throttles remain distinct. See [Upgrading](../install/upgrading.md).

Platform previews preserve the fresh configuration owned by other topics. Applying an expired or conflicting preview requires a new review. Domain changes retain DNS/TLS, alternate-login, OAuth and passkey recovery checks. See [Services administration](./services-administration.md).

### Data

`/admin/data` is a directory. It reads the aggregate inventory without polling every data family. Open a workspace to inspect its authoritative evidence:

- **OpenStreetMap:** extract age, paginated disk/build inventory, OSM and font downloads, and Overpass conversion.
- **Overture:** release sync, durable linking and advanced recovery phases.
- **Search & places:** search index, ambient data and notable-place publication.
- **Transit:** Sources, Catalog, Credentials, Pipeline and Mobility tabs. Sources shows desired acquisition separately from active publication; Catalog retains paired pin review and validation. Credentials retains actor-scoped reauthentication without putting secrets in navigation state.
- **Coverage & freshness:** geography, publication, freshness and rights evidence.
- **Prepared transfers:** existing staged artifact import/export review.
- **Advanced operations:** full update, hardlink sync and destructive cleanup.

Launchers open one existing schema-driven operation form at a time. The API still owns fields, defaults, validation and preview. Destructive operations retain explicit confirmation. Hidden workspaces do not run their domain status queries. See [MOTIS operations profiles](./motis-operations-profiles.md) and [Public transit](../features/public-transit.md).

### Coverage & freshness

`/admin/data/coverage` reports eight domains: Addresses, POIs, Transit, EV, Parking,
Fuel, Cameras and Traffic. Publication, freshness, runtime, geography and rights
remain separate observations. **Unknown** means evidence is missing or cannot
be verified. See [Coverage & freshness](./coverage-freshness.md).

### Cache (System)

The Redis/Valkey cache inspector — list the cache namespaces (geocoding
results, provider responses, and the rest) with their key counts, and clear one
namespace or the whole application cache. A scoped Redis glob must begin literally
with `int:` or `cache:` and contain at most 256 characters. **Preview pattern**
counts without deleting or changing invalidation state; counts are estimates under
concurrent writes and SCAN duplication. **Clear previewed pattern** requires a
confirmation of the captured target. Session/job/foreign prefixes and unrestricted
`*` are rejected. **Clear all** also stays within OpenMapX cache prefixes. Web clears never run
`FLUSHDB` or `FLUSHALL` on a shared Redis instance.

Clears consume SCAN pages and delete bounded batches, preserving the shared
invalidation fence against concurrent cache fills.

Handy after switching a provider or credential so
stale responses don't linger.

### Activity

Follow queued jobs and inspect **Audit Log** or **Application Logs**. Application
job details stream live with reconnect and polling fallback; Data Manager jobs
use polling. A queued response is acceptance, so wait for a terminal job result.
See [Monitoring](./monitoring.md).

### Settings

Configure sign-in, email delivery, map defaults, data use and notifications.
Save changes in the topic you are editing. Email tests use the saved configuration. Legal and
controller facts belong to Privacy setup. Valid environment values take precedence over saved values, then defaults.
Environment overrides appear read-only; empty or invalid environment values do
not necessarily override a valid saved setting. JSON export excludes secrets.

Authentication edits the effective four-field policy as one reviewed change.
Existing sessions keep their original expiry; disabling new 2FA enrollment keeps
existing factors and sign-in challenges. Environment-owned email verification is
read-only. See [Authentication methods](./users-and-access.md#authentication-methods).

### Privacy setup

Full administrators use `/admin/privacy-setup` for controller details, email
delivery, retention and source declarations. Cases are handled in privacy
casework. See [Data-subject requests](./data-subject-requests.md).

## CLI coverage and deliberate exclusions

| Task                                                       | Admin location                 |
| ---------------------------------------------------------- | ------------------------------ |
| Service selection, status, lifecycle, builds and logs      | System → Services / Deployment |
| Release check/update and deep probes                       | System → Updates / Health      |
| Source downloads, transit sync, indexes, links and cleanup | Data workspaces                |
| Extension install/update/removal                           | Extensions                     |
| Account administration                                     | Users                          |
| Snapshot create/list/restore/delete                        | System → Backups               |
| Application cache clearing                                 | System → Cache                 |
| Transitous pin inspection and approval                     | Data → Transit → Catalog       |

Integration scaffolding, validation, building and packaging remain developer CLI
workflows. The panel excludes `compose down --volumes`, unrestricted Redis flushes
and unrestricted destructive host commands. Overture advanced recovery retains its specialized pull, ingest and extraction controls; use orchestrated data operations for routine administration.

## Where to go next

Choose [Services](./services-administration.md),
[Integrations](./integrations-administration.md),
[Extensions](./community-extensions.md), [Users](./users-and-access.md),
[Monitoring](./monitoring.md) or [Backup and restore](./backup-and-restore.md).

## Administration navigation

Use the same menu on desktop and mobile. Expand a group to see its pages
without leaving the current task. On a small screen, use the menu button at
the top left.

- **Overview**, **Activity** and **System** show what needs attention, what ran and how to maintain the instance.
- **Data**, **Integrations** and **Extensions** manage map data, configured providers and installed software.
- **Users**, **Privacy** and **Settings** manage access, privacy obligations and application behavior.

Use **Search administration** (Cmd/Ctrl+K) to find a page, setting, service,
integration or data task. For example, search for `SMTP` to focus the host
field or `audit log` to open the corresponding Activity tab. Search opens the
control without running the task or changing its value.

Settings groups Authentication, Email, Map, Data use and Notifications. Operator details,
legal facts and privacy retention belong to Privacy setup. The email readiness
step links to Settings → Email. Configuration migration export and import and
protected credential transfer belong to System → Configuration transfer.

System groups Services, Deployment, Updates, Backups, Health, Cache and
Configuration transfer. Explicitly hosted deployments show Cache and
Configuration transfer; host operations and the unsupported Platform editor are
hidden. When deployment status is unknown, troubleshooting topics remain visible.

Existing Services, Transit, Coverage and Cache URLs redirect to their canonical
workspace, retaining supported public navigation state. Ordinary unsaved drafts
survive topic changes. The draft count in the top bar can discard all ordinary
drafts after confirmation, including drafts for a removed service or integration.
Draft values remain in this browser document's memory only.

## Privacy case navigation

Casework uses `?case=<id>&section=<section>` for direct, authorized detail access independently of queue membership. Identity, Tasks, Decisions, Export and Events are addressable disclosures. Ordinary case form inputs survive section toggles; the export controls dispose when closed. Available work and denial reasons come from the server capabilities, and version conflicts require refresh.

An export started from a case returns to that case after the administrator sign-in. Configuration stays in Privacy setup. On narrow screens a case selector replaces the long side queue.
