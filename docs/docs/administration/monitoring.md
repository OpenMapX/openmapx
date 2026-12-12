---
title: Monitoring & logs
description: External uptime check, the attention list, notifications, the watchdog, the diagnostics report, logs, metrics and the admin audit trail.
sidebar_position: 6
---

# Monitoring, health & logs

Set up one check from outside the instance first: it is the only thing that
notices when the database, the API or the whole host is down. Inside the
instance, OpenMapX watches its services, storage, jobs and certificate, lists
what needs you in the attention list and can send you an email or a webhook
message. Full administrator access is required for the administration views.

| Symptom                               | Start here                                        |
| ------------------------------------- | ------------------------------------------------- |
| Instance, database or host down       | [External uptime check](#external-uptime-check)   |
| Something needs the administrator     | [Attention list](#the-attention-list)             |
| Service unhealthy or restarting       | Attention list, the service's page and its logs   |
| Asking for help with a problem        | [Diagnostics report](#health-page-and-the-report) |
| Feature has no usable regional data   | Coverage & freshness                              |
| Transit provider skipped or slow      | Transit provider health                           |
| Queued operation did not finish       | Activity → Jobs                                   |
| Unexpected administration change      | Activity → Audit Log                              |
| Road conditions do not affect routing | Live road conditions below                        |

## External uptime check

Point an uptime monitor that runs somewhere else (a hosted monitor, or Uptime
Kuma on another machine) at the public status endpoint, about once a minute:

```
GET https://<DOMAIN>/api/status
```

Check the body, not only the HTTP status. When PostgreSQL is down, the API
still answers HTTP 200 and reports the database in the body (shortened here):

```json
{ "stale": false, "unavailable": false, "services": [{ "id": "postgresql", "status": "down" }] }
```

Alert unless the answer is HTTP 200 **and** the `services` entry with `id`
`postgresql` has `status` `up`. With `curl` and `jq`:

```bash
curl -fsS https://maps.example.org/api/status |
  jq -e '.services[] | select(.id == "postgresql") | .status == "up"'
```

In a monitor with a JSON query, query `services[id="postgresql"].status` and
expect `up`. A connection error, a timeout or any other HTTP status is an
outage of the API, the proxy or the host. An answer with `stale: true` is the
last good reading, kept for at most five minutes while a refresh fails; after
that the API answers 503 with an empty `services` list.

Everything else on this page runs inside the instance and needs the API and
the database. While either is down, nothing is listed and nothing is sent, so
this external check is the only way to learn that the database, the API or the
host is down.

The answer is cached for 15 seconds, and one address may ask 60 times a minute.
It carries no URLs or error messages; administrators read those at
`/api/admin/status`.

### Status dashboard

`/status` shows the public system-health snapshot, linked from **Admin → Overview**. It calls `/api/status`, which reports `up`, `down`, or `not
configured` with a measured response time. This public representation never
varies by session cookie and omits target URLs, dependency errors, and refresh
error detail. Administrators can retrieve those fields from the separately
authenticated `/api/admin/status` endpoint; that response is always marked
`private, no-store`.

Two groups of checks run:

- **Infrastructure and external services**, probed directly: PostgreSQL (a
  `SELECT 1`), Redis (a `PING`), the GitHub API (used by the catalog and store),
  and SMTP (a TCP connect to the configured mail host). A dependency without its required configuration, such as `REDIS_URL` or `SMTP_HOST`, reports **Not configured**.
- **Integration health checks**, drawn from each enabled integration's manifest.
  The status endpoint reads the latest results produced by the background
  health scheduler instead of probing providers on every public request. This
  avoids spending API quota merely because someone opened or refreshed the
  status page. An administrator can still force a fresh sweep from the
  integrations health view.

The page groups results by category (Infrastructure first) and shows a running
count of operational / down / not-configured services. Toggle **Auto-refresh**
to refresh the view every 30 seconds while the tab is visible, or hit
**Refresh** on demand. Requests within 30 seconds reuse one process-local
snapshot, and concurrent refreshes share one dependency probe fan-out. The
public response is additionally cacheable for 15 seconds, with 45 seconds of
stale-while-revalidate, and has a dedicated per-IP limit of 60 requests per
minute.

If a refresh fails, the API may serve the last successful snapshot for at most
five minutes with `stale: true` and `snapshotAgeMs` reporting its monotonic age.
Wall-clock adjustments cannot extend this window. After five minutes the API
returns an unavailable representation with an empty service list, rather than
exposing outdated dependency detail. Integration results advance when the
background scheduler publishes its next snapshot, unless an administrator
forces a sweep.

The status page is a reading of dependencies, not the attention list: a
dependency that is down here becomes an attention item only when the checks
described below notice it.

## When a part of the instance is down

| Down or busy                                               | Still works                                                                                                                                                                                    | Does not work                                                                                                                                                                                              |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PostgreSQL                                                 | The external check, which reads `postgresql` `down`. On the host: `openmapx check` (with storage), `openmapx system diagnostics --offline` and `openmapx control status`. The operations agent | The admin panel, whose sessions live in the database; monitoring, the attention list and notifications. Nothing about the outage is stored or sent. After recovery, the next check raises what still holds |
| The operations agent, unreachable                          | Job, integration and certificate monitoring; notifications; `ops-agent-unreachable` after two minutes, critical from the fifth                                                                 | Service, storage and watchdog judgements: their items stay as they are and none clears                                                                                                                     |
| The operations agent, busy                                 | Reads, which have their own capacity; a busy answer never counts as unreachable                                                                                                                | Nothing                                                                                                                                                                                                    |
| An update, converge or revert running, or a backup restore | Job, integration, certificate and storage monitoring; notifications. The agent is judged again once the job has run for an hour and the agent has not answered for 30 minutes                  | Service monitoring and the watchdog                                                                                                                                                                        |
| The API                                                    | The external check, which fails; the host CLI                                                                                                                                                  | Everything in the instance                                                                                                                                                                                 |

## The attention list

Everything that needs an administrator is one stored item in the attention
list. The services, storage, jobs, integrations and certificate are checked by
the API every minute; updates, backups and extensions add their own items. The
list is shown:

- in the bell of the admin top bar, whose badge counts the unacknowledged
  warning and critical items and takes the colour of the most severe one; the
  sidebar's **Overview** entry shows the same count;
- in full on **Overview**, under **Needs Attention**: title, source, age,
  detail and the action link of each item;
- by `openmapx attention` on the host, or `openmapx attention --json` for
  scripts, which prints `{"items": [...]}`;
- by `GET /api/admin/attention`. Each item has `key`, `severity` (`info`,
  `warning` or `critical`), `source`, `title`, `detail`, `action`,
  `clearance`, `acknowledgedAt`, `raisedAt` and `updatedAt`.

The Overview's `systemHealth` is `down` while a critical item is listed and
`degraded` while a warning item is; information items never count.

### How an item ends

Each item says how it ends, in `clearance`:

- `condition`: a state that ends only when its check sees it gone, for example
  a stopped service that runs again. **Acknowledge** mutes it: it leaves the
  badge, its pending notifications are cancelled, and it stays listed under
  **Acknowledged** until the state ends.
- `acknowledge`: a notice that something happened, for example a failed job or
  a watchdog restart. **Acknowledge** removes it. The same occurrence is not
  raised again; a new one is. Acknowledged notices are deleted after 7 days.

A check judges each key once a minute and counts consecutive readings in the
database, so an API restart keeps the counts and the items. An item is raised
only after the number of bad readings below, and a condition clears only after
the stated good readings, so a service that restarts in passing raises
nothing. While an update, converge, revert or backup restore runs, the service
checks and the watchdog pause. A service under a lease, such as one a backup
is archiving or a data build is using, and every service that depends on it
are not judged until the lease's deadline.

### Attention keys

A key's prefix keeps its meaning in every release: a changed meaning gets a new
prefix and the old one is no longer raised. Scripts can rely on the keys below.
Notices are the items whose `clearance` is `acknowledge`. The core services are
`api`, `web`, `postgis`, `redis`, `traefik` and `data-manager`.

| Key                                          | Severity                                                | Raised when                                                                                                                                      | Ends                                                              |
| -------------------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- |
| `ops-agent-unreachable`                      | warning; critical from the fifth reading                | For two readings the API could not reach the operations agent: connection refused or timed out, or the agent rejected the API's token or release | Two good readings                                                 |
| `service-unhealthy:<id>`                     | critical for a core service; warning otherwise          | The container is unhealthy for three readings, or restarting for two                                                                             | Three healthy readings                                            |
| `service-stopped:<id>`                       | critical for a core service; info otherwise             | An enabled service does not run for two readings (a core service) or 30 minutes (others), and no administrator stopped it                        | Two readings running                                              |
| `service-unverified:<id>`                    | warning                                                 | The container fails the check that OpenMapX created it; **Apply** on the service page recreates it                                               | Two good readings                                                 |
| `service-crash-loop:<id>`                    | critical                                                | Docker restarted the same container three times within ten minutes                                                                               | 30 minutes without a restart                                      |
| `service-watchdog-restarted:<id>`            | info, notice                                            | The [watchdog](#watchdog) queued a restart; the item links to its job                                                                            | Acknowledged, or the next restart                                 |
| `service-watchdog-exhausted:<id>`            | critical                                                | Three watchdog restarts within an hour did not help                                                                                              | Ten healthy readings, or the service disabled                     |
| `storage-low:<filesystem>`                   | warning or critical                                     | Free space or inodes of `data`, `backups`, `state` or `docker` are low, for two readings; the title names the paths that share the filesystem    | Two readings 10 % above the warning threshold                     |
| `job-failed:<source>:<type>`                 | warning, notice                                         | The newest job of that type in the last seven days failed; the item links to it                                                                  | Acknowledged, or a later job of the type succeeds                 |
| `job-recovery-required:<jobId>`              | critical                                                | A job waits for recovery, or a data job was interrupted. Run `openmapx control status` and `openmapx control resolve` on the host                | The job leaves that state                                         |
| `integration-unhealthy:<id>`                 | info                                                    | An enabled integration's health check reads down five times                                                                                      | Three readings up                                                 |
| `integration-task-failing:<id>:<task>`       | warning                                                 | The last three runs of an integration's scheduled task failed                                                                                    | A successful run                                                  |
| `tls-certificate-expiring`                   | warning below 14 days; critical below 3 days or expired | The certificate on port 443 for `DOMAIN` expires soon, read hourly; not checked for `localhost`, an IP address or a set `OPENMAPX_PROXY_NETWORK` | Two good readings                                                 |
| `tls-certificate-untrusted`                  | critical                                                | The certificate on port 443 is issued by itself, such as Traefik's default certificate                                                           | Two good readings                                                 |
| `notifications-unconfigured`                 | info                                                    | Notifications are on, but neither mail nor a webhook is set up                                                                                   | Mail or a webhook set up, or notifications off                    |
| `notification-delivery-failing:<channel>`    | warning                                                 | A notification on `email` or `webhook` still failed after its retries; notified on the other channel only                                        | The next successful send or test on it, or the channel turned off |
| `platform-update-available:<manifestDigest>` | info; warning for a release with security fixes         | A newer release is available on the channel                                                                                                      | The update is applied or no longer the newest                     |
| `platform-update-check-failing`              | info                                                    | The daily release check has not succeeded for 7 days                                                                                             | A successful check                                                |
| `platform-update-failed`                     | warning, notice                                         | An update changed nothing                                                                                                                        | Acknowledged, or a later update succeeds                          |
| `platform-update-rolled-back`                | warning, notice                                         | An update was rolled back                                                                                                                        | Acknowledged, or a later update succeeds                          |
| `platform-update-partial`                    | critical                                                | An update stopped after the database migration                                                                                                   | The update is finished or reverted                                |
| `platform-update-recovery`                   | critical                                                | The outcome of an update, converge or revert is unknown                                                                                          | The job is resolved                                               |
| `platform-update-unreadable`                 | critical                                                | The operations agent cannot read the update's state, and refuses updates and configuration changes                                               | The state is readable again                                       |
| `platform-update-links-owed`                 | warning                                                 | The data links of an update are not applied                                                                                                      | A converge applies them                                           |
| `platform-update-root-held:<leaseId>`        | warning                                                 | An update's finish or revert cannot settle, and the agent keeps its lease                                                                        | The lease settles                                                 |
| `platform-converge-failed`                   | warning                                                 | Applying the configuration failed                                                                                                                | A converge succeeds                                               |
| `platform-converge-incomplete`               | info                                                    | Applying the configuration left some services as they were                                                                                       | A complete converge                                               |
| `engine-data-format:<serviceId>`             | warning                                                 | A service stays on an older image because its data is from an older engine version                                                               | Its data is moved to the new version                              |
| `backup-failed:scheduled`                    | warning; critical after two failed slots                | The scheduled backup failed                                                                                                                      | A scheduled backup succeeds                                       |
| `backup-operation-failed:<operation>`        | warning                                                 | A backup operation failed                                                                                                                        | The operation succeeds                                            |
| `backup-stale`                               | warning after 48 hours; critical after 7 days           | No backup for that long                                                                                                                          | A backup succeeds                                                 |
| `backup-expiring`                            | critical                                                | The newest backup expires soon and nothing newer exists                                                                                          | A newer backup                                                    |
| `backup-prune-failed`                        | warning                                                 | Deleting expired backups failed, or no prune has run for 48 hours                                                                                | A prune succeeds                                                  |
| `backup-copy-failed:<targetId>`              | warning                                                 | The off-host copy to a target failed                                                                                                             | A copy to the target succeeds                                     |
| `backup-offhost-unencrypted`                 | warning                                                 | Off-host copies are not encrypted                                                                                                                | `BACKUP_RECIPIENTS` set                                           |
| `backup-verify-failed`                       | critical, notice                                        | The weekly restore test of the newest backup failed                                                                                              | Acknowledged                                                      |
| `backup-restored`                            | info, notice                                            | The instance was restored from a backup; everything after it is gone                                                                             | Acknowledged                                                      |
| `extension-incompatible:<id>`                | warning                                                 | An extension was disabled because this release cannot run it                                                                                     | The extension is updated, enabled or removed                      |
| `extension-rollback:<jobId>`                 | critical                                                | A failed install or update of an extension is not undone yet                                                                                     | The rollback completes                                            |
| `extension-selection-retired`                | critical                                                | `OPENMAPX_ENABLED_SERVICES` names disabled or incompatible services                                                                              | The variable is corrected                                         |
| `extension-selection-dependency`             | warning                                                 | A selected service requires a disabled extension service                                                                                         | The selection no longer requires a disabled service               |
| `extension-withdrawn:<id>`                   | warning                                                 | An installed extension was withdrawn from the catalogue                                                                                          | The catalogue lists it again, or it is removed                    |
| `extension-advisory:<id>`                    | warning or critical                                     | A security advisory names an installed extension                                                                                                 | The advisory no longer applies                                    |

If the backup inventory is unavailable, the filesystem that holds backups
can still raise a low-space warning. It needs a successful inventory read
before free space can count toward clearing the warning.

## Notifications

Warning and critical items can be sent by email and to a webhook. Information
items are never sent. Set the channels on **Settings → Notifications**
(`/admin/settings/notifications`), or in `infra/docker/.env`, which wins over
the page:

| Setting                       | Environment variable            | Default   | Meaning                                                  |
| ----------------------------- | ------------------------------- | --------- | -------------------------------------------------------- |
| `operations.notifySeverity`   | `OPERATIONS_NOTIFY_SEVERITY`    | `warning` | Lowest severity sent: `warning`, `critical`, or `off`    |
| `operations.notifyEmail`      | `OPERATIONS_NOTIFY_EMAIL`       | `true`    | Email the administrators                                 |
| `operations.notifyWebhookUrl` | `OPERATIONS_NOTIFY_WEBHOOK_URL` | empty     | Webhook URL, kept as a secret; empty sends no webhook    |
| `operations.watchdog`         | `OPERATIONS_WATCHDOG`           | `true`    | Let the [watchdog](#watchdog) restart unhealthy services |

A change on the page applies at once. A changed value in `infra/docker/.env`
reaches the API only when it is recreated: run `openmapx services update api`
on the host.

**Send test notification** on that page sends one message on every channel at
once and shows for each whether it was sent, skipped or failed. Activity
records each test as `attention.test_notification.send`. When no mail
provider is configured, the page says so and links to the email settings.

When an item is raised or becomes more severe, a notification is due five
minutes later. If an item clears and returns, the new occurrence gets its own
five-minute delay. It is not sent when, by then:

- the item is gone, acknowledged or less severe, or rose further (one message
  at the higher severity goes out instead);
- its severity is below the setting, or its channel is off;
- the same key was sent on that channel in the last 24 hours at the same or a
  higher severity;
- it is more than 24 hours overdue, or it came back with a restored database.

A service that flaps while restarting therefore sends nothing, and a key that
keeps flapping sends at most one message a day per channel. Nothing is sent
when an item clears; the badge shows open items. A notification carries the
item's severity and title, with personal data and links removed, never its
detail.

Notifications that are due together go out as one message per channel.
Email and webhook delivery run concurrently. Each batch has four minutes to
send. A timeout counts as a failed attempt. A failed
send is retried after 1, 2, 4 and 8 minutes; delivery is at least once, so a
receiver can get a repeat. After the last retry the item
`notification-delivery-failing:<channel>` is raised and sent on the other
channel only. The item ends with the next successful send or test notification
on that channel, or when that channel or all notifications are turned off.
If the API cannot raise the item, it logs a warning for that channel and
continues dispatching notifications.

### Email

One mail goes to every administrator who has an address and is not banned, in
the instance's default language: the subject `[OpenMapX] 2 problems need
attention`, one line per problem, and a link to `https://<DOMAIN>/admin`. It
uses the instance's mail provider; see [Email](../install/configuration.md#email).

### Webhook

When a webhook URL is set, OpenMapX sends a `POST` request to that URL, and
only to that URL, with each batch. This is the only request it makes for
notifications. The body carries the items' keys, severities, titles and when
they were raised, never their details:

```json
{
  "format": "openmapx-attention",
  "version": 1,
  "batchId": "0193b0c7-1d2e-7c3a-9f00-4b1d2e3f4a5b",
  "sentAt": "2026-11-25T10:05:00.000Z",
  "message": "OpenMapX: 2 problems need attention. Disk space low (data). Service valhalla is unhealthy.",
  "items": [
    {
      "id": "0193b0c7-0000-7000-8000-000000000001",
      "key": "storage-low:data",
      "severity": "warning",
      "title": "Disk space low (data)",
      "url": "https://maps.example.org/admin",
      "raisedAt": "2026-11-25T10:00:00.000Z"
    },
    {
      "id": "0193b0c7-0000-7000-8000-000000000002",
      "key": "service-unhealthy:valhalla",
      "severity": "warning",
      "title": "Service valhalla is unhealthy",
      "url": "https://maps.example.org/admin",
      "raisedAt": "2026-11-25T09:58:00.000Z"
    }
  ]
}
```

`items[].id` stays the same across retries, so a receiver can drop repeats.
`url` is null while `DOMAIN` is unset. `message` is one line for receivers that
show a single string. Within `version` 1 fields are only added; a receiver
should ignore fields it does not know. A change to a field's meaning would come
as `version` 2.

The request has a 10-second timeout and follows no redirect: any answer outside
2xx, a redirect included, counts as a failure. The URL may name an address on
your network, since you chose it. Treat it as a secret, because chat webhook
URLs and ntfy topics work as passwords: OpenMapX neither logs nor stores it or
the receiver's answer, and records a failure only as `http_<status>`,
`timeout`, `refused` or `dns`.

**ntfy.** ntfy shows a JSON body as it is unless it is told to use a template.
Add its template parameters to the topic URL so the notification shows the
`message` line:

```
https://ntfy.example.org/openmapx?template=yes&title=OpenMapX&message=%7B%7B.message%7D%7D
```

`%7B%7B.message%7D%7D` is `{{.message}}`, encoded for the URL. The setting
refuses a URL with a user name or password (`user:password@`). For a protected
topic, add ntfy's `auth` query parameter to the URL instead, which carries the
access token as described in ntfy's documentation on authentication.

## Watchdog

Docker restarts a container that exits, but not one that keeps running while
its health check fails. The watchdog does: when a service has been unhealthy
for three readings, it queues the ordinary restart job, shown as **Watchdog**
in Activity, and raises the notice `service-watchdog-restarted:<id>` with a
link to that job.

It restarts only an enabled service whose current container was healthy at
least once. It never restarts the operations agent, the API, Traefik, Data
Manager, PostGIS or Redis, a service that is leased (or depends on a leased
one), or a service whose restart is already queued or running. It does
nothing while monitoring is paused, an update is open, or an update, converge,
revert or scheduled backup is queued or running. Each restart needs three
fresh unhealthy readings. Before dispatch, the job checks the setting, pauses
and leases again and requires a fresh inspection showing the same running,
unhealthy container. If it cannot confirm eligibility, Activity records
`skipped: true` in the job result. The notice reports that a restart was queued.

After an interruption the API only looks up an existing watchdog request.
It follows a restart the agent admitted. If inspection ended before reservation,
or the agent confirms the key was never admitted after the deadline and grace
period, the job ends as interrupted. A later sweep decides whether to try again.

The watchdog allows three restart attempts per service in 60 minutes. An
attempt the agent explicitly refuses as busy ends immediately and does not
count. A sweep clears the matching notice while the job is within 60 minutes
of creation. Other failures count,
including a queued restart that starts but skips the restart because it cannot
confirm eligibility. The job log explains why it skipped. When
the service is still unhealthy after the last allowed restart, the critical item
`service-watchdog-exhausted:<id>` is raised and the watchdog leaves the service
alone until it has been healthy for ten readings, the watchdog is switched off,
or the service is disabled or removed. Fix the cause from the service's logs.

To switch the watchdog off, turn off **Restart unhealthy services** on
**Settings → Notifications**, or set `OPERATIONS_WATCHDOG=false` in
`infra/docker/.env` and recreate the API with `openmapx services update api`.
Unhealthy services are still listed and notified.

## Health page and the report

**System → Health** (`/admin/system/health`) shows one bar per filesystem with
its free space and inodes and the paths that share it, and the results of the
deployment checks (`openmapx check`). **Run checks** runs them again;
**Create report** also collects the diagnostics report. The preview lists which
sections could be collected, what was left out and whose logs are included;
**Download** saves the report and records the download in the audit log.

From the host, `openmapx system diagnostics --session-file <file>` creates the
same report through the API and writes it to
`openmapx-diagnostics-<UTC time>.json`, or to `--out <file>`, readable by you
only. When the API does not start, `openmapx system diagnostics --offline`
builds the report on the host from Docker and the files alone: container
state, statistics, storage, the checks and the failing services' logs. The
parts that need the API read as unavailable.

The report is one JSON document of at most 2 MiB, measured in the downloaded
encoding. It contains release and images, host,
services, checks, storage, attention items, failed jobs of the last 30 days,
extensions, the update and backup summaries, up to 200 log lines of each
failing service and up to 500 API warnings and errors of the last 24 hours.
When logs are shortened to fit, each shortening note gives the original and
final counts. Every free text passes a filter that removes secrets, personal data, links,
the instance's paths and its domain, and the logs of geocoders, Dawarich and
local AI are left out entirely.

A filter can miss free text an engine logs, such as a name or an address
written in a way it does not recognise. Read the report before you attach it
to an issue or send it to anyone.

## Logs

There are two log surfaces, and they answer different questions.

### Service container logs

For "what is this backend service doing right now," open a service's **Logs** tab
(or **More actions → Logs**) under `/admin/system/services/<id>`. It streams that container's
output live, tailing the most recent lines. It uses the same output as the equivalent
`services logs` CLI command, in the browser. This is the place to watch a build
finish or diagnose a container that won't come up. Full coverage is in
[Services administration](./services-administration.md).

### Container log rotation

Docker's default `json-file` log driver never rotates, so a busy container's log
can fill the disk. OpenMapX therefore gives every container Docker's `local` log
driver, rotated at 20 MB per file and 5 files per container (`max-size` `20m`,
`max-file` `5`). Built-in services use this default. A community service whose
manifest sets `logging` (the elevated `logging` grant, refused until its
installation approves it) keeps that block; every other service gets the
default.

To leave the log driver to the Docker daemon instead, set
`OPENMAPX_CONTAINER_LOGGING=daemon` in `infra/docker/.env`. Containers then get
no log settings from OpenMapX, and the daemon's default from
`/etc/docker/daemon.json` applies, for example a host that ships logs through
journald, syslog or a logging plugin. A value this release does not know also
leaves the driver to the daemon, and `openmapx check` warns about it
(`logging.mode`).

The host CLI reads the value from `.env` each time it renders. The operations
agent, which renders for the admin panel, receives it when its own container is
created. After changing the value, run `openmapx services update ops-agent` on
the host before you use **Apply changes** in the admin panel; otherwise the
panel renders with the previous value.

A log collector such as Filebeat, Fluent Bit, Vector or Promtail that reads
Docker's `json-file` files under `/var/lib/docker/containers` receives nothing
from a container that logs with `local`, whose files have a different format.
On such a host, set `OPENMAPX_CONTAINER_LOGGING=daemon` before updating and give
`daemon.json` its own limits, for example
`"log-opts": {"max-size": "20m", "max-file": "5"}`, because with `daemon`
OpenMapX writes no rotation for any container. Alternatively, have the collector
read logs through the Docker API (`docker logs`).

A container keeps the log driver it was created with. A change, including the
move to `local` when updating from a release without this default, takes effect
when the container is recreated: **Apply changes** (or **Start** for a stopped
service) on its service page, or `openmapx services update <id>`. The service
page never replaces the database (`postgis`), the cache (`redis`), the control plane (`api`,
`ops-agent`, `traefik`) or `data-manager`; these move when an update replaces
them or through `openmapx services update <id>` on the host. Recreating
`postgis` restarts the database. Until then `openmapx check` warns about each
running container that still logs with `json-file` without `max-size`
(`logging:<id>`).

The service **Logs** tab, `services logs` and the diagnostics report read logs
through `docker logs`, which reads the `local` driver. With a daemon driver that
keeps no local copy (dual logging turned off in `daemon.json`), these show no
lines; read the logs where the daemon ships them.

**Download** on the **Logs** tab saves the selected number of lines as
`<service>-<UTC time>.log`. The file holds the same snapshot the tab shows,
with the secrets the operations agent recognises redacted, but it is not passed
through the diagnostics report's personal-data filter: read it before sharing.
Each download is recorded in the audit log as a service log read.

### Application logs

Open **Activity → Application Logs** for the API and integration log stream. It renders the API's structured (pino) log stream with a console-style view:
timestamp, level, source, and message, with any structured metadata appended.

Filter by **level** (a minimum level; `warn` includes warnings and higher levels), by **source** (the emitting subsystem), and by **time range**, plus a
free-text search. Auto-refresh polls every five seconds and follows the tail; pause
it to scroll back. Two things worth knowing about retention:

- Recent logs at every level live in an **in-memory ring buffer** (the most recent
  10,000 entries by default), so the viewer is fast but a restart clears them.
- `warn`, `error` and `fatal` entries are also submitted to `app_log` on a
  best-effort basis. Database unavailability can lose persisted entries; logs
  are not a guaranteed audit or delivery channel.

For both log stores, the API accepts `since` from 0 through 8640000000000000
milliseconds since the Unix epoch. Dates from year 10000 through that upper
limit are valid for stored logs too. An out-of-range timestamp returns HTTP 400.

The switch above the filters chooses between the two: **Since last restart, all
levels** reads the ring buffer, and **Stored warnings and errors** reads
`app_log` for all retained rows, newest first, with the same filters (its search
matches the message only). Rows preserved for a data-subject request can appear
beyond the configured retention period. Stored mode does not auto-refresh; use
**Refresh** to reload it. The source picker lists at most 100 sources from a fixed
30-day window, alphabetically, and ignores the level filter and other filters.
Sources with only older rows can be missing from the picker when retention is
longer or rows are preserved; those rows still appear with source **All**.

Persisted application logs are pruned daily using the server-log retention,
`RETENTION_SERVER_LOG_DAYS` or the value set in the administration (30 days by
default). Review the value against
the deployment's published policy. Entries about a person with an open
data-subject request stay while that request still needs them, including while
an operator still has to handle the logs for it: until they are captured for the
response or the request is closed.

New application-log entries pass through the same bounded sanitizer before the
in-memory buffer and database. Request lifecycle entries contain only an internal
request ID, method, matched route template, status, duration, and safe error class.
External URLs are represented by a normalized hostname and a SHA-256 digest
prefix for correlation; credentials, paths, queries, and fragments are not
retained.

### Purging historical application logs

Logs created before this protection was deployed may already contain sensitive
URLs. Upgrades do not delete them automatically: retention is an operator policy,
and an automatic purge could destroy evidence or records your organization must
keep. First make and verify a database backup, review your legal and incident-
response retention requirements, and record the UTC deployment time of the
protected API. In your normal PostgreSQL administration client, preview and then
delete only rows older than that operator-chosen cutoff:

```sql
SELECT count(*)
FROM app_log
WHERE created_at < TIMESTAMPTZ '2026-08-25 00:00:00+00';

BEGIN;
DELETE FROM app_log
WHERE created_at < TIMESTAMPTZ '2026-08-25 00:00:00+00';
COMMIT;
```

Replace the example timestamp with your deployment cutoff. Confirm the previewed
row count before `DELETE`; the operation is irreversible without the backup. To
retain a forensic copy, restrict access to the backup according to the same or
stronger policy as the live database. There is intentionally no environment flag
that restores raw request or URL logging.

The viewer is read-only.

## Coverage and freshness evidence

Full administrators can open [Coverage & freshness](./coverage-freshness.md)
at `/admin/data/coverage`. This is a read-only operator report, not a health probe
or a legal/geographic completeness claim. It combines the data-manager's
bounded publication observations with passive integration and provider-health
observations. Opening or refreshing it does not acquire a provider probe lease,
run a job, change a policy, or mutate a cache.

The report deliberately keeps these questions separate: what is configured,
what was actually published, which region the publication is known to relate
to, when the active version was successfully checked, whether the freshness
deadline has passed, whether the runtime has a recent observation, and whether
the selected usage assessment has the required rights. A stale or expired
publication can remain visible as historical evidence, while an unknown state
means the required fact is unavailable or unverified. See the coverage guide
for the timestamp meanings, sidecar diagnostics, and existing corrective
workflows.

:::note[Status vs. service catalog]
The status dashboard reports whether the API can reach each dependency. It is not the Docker control plane. To start, stop, or
inspect a container's lifecycle state, use the service catalog under
`/admin/system/services`; see [Services administration](./services-administration.md).
:::

## Transit provider health

Open **Admin → Transit → Provider health**. The table shows success/failure
counts, recent failure rate, latency and circuit state from shared Redis/Valkey
records. The shared circuit distinguishes `healthy`, `degraded` and `open`;
after cooldown, one process can acquire the half-open probe lease.

The **Status** column and the read API's `state` field show what the next
request meets:

| State       | Meaning                                                                   |
| ----------- | ------------------------------------------------------------------------- |
| `healthy`   | No recent counted failures that degrade the provider                      |
| `degraded`  | Recent counted failures; requests still reach the provider                |
| `open`      | Requests skip the provider until `retryAt`, shown as "open until"         |
| `half-open` | The cooldown has ended; the next request is a trial probe that decides it |

Reading the table never claims the probe lease, so a provider can stay
`half-open` until real traffic arrives. The last error shows the bounded
operator message, or the failure outcome when none was recorded.

| Transition or limit   | Default                                                                                    |
| --------------------- | ------------------------------------------------------------------------------------------ |
| Recent window         | Up to 100 counted calls                                                                    |
| Degraded              | Two consecutive counted failures, or at least four samples with failure rate at least 25%  |
| Open                  | Five consecutive counted failures, or at least ten samples with failure rate above 50%     |
| Cooldown sequence     | 5, 10, 20, 40, then 60 minutes on repeated opening                                         |
| Recovery              | A successful half-open call moves to degraded; three consecutive successes restore healthy |
| Half-open lease       | 30 seconds                                                                                 |
| EMA latency weighting | 0.2                                                                                        |
| Record expiry         | 30 days since last write                                                                   |

Timeouts, connection failures, upstream 5xx and other 4xx responses,
authentication failures and invalid payloads count toward opening. Valid empty
responses, policy rejections, bad caller input and quota denial do not. Bad
caller input includes a "not found" answer for a stop, station or line
identifier a user supplied, so requests for bogus identifiers cannot open a
provider's circuit; a "not found" on a fixed endpoint still counts. Lifetime
failure totals can therefore differ from counted failures in the recent window.
A cancelled call, whether the user left or a reload retired the provider, is
not recorded here at all: it appears only in metrics, so it never hides the last
real error. A cancelled half-open probe gives its lease back, so the next
request can probe immediately instead of waiting for the lease to expire.

If Redis is unavailable, the circuit returns a diagnostic and leaves provider
requests enabled. This differs from the quota-bound upstream runtime, which
refuses uncoordinated production refreshes without its store. Investigate store
failures before interpreting an empty health table as healthy providers.

After fixing a credential or endpoint, **Reset** clears that provider's window
and cooldown. Resetting does not repair the provider; verify a real request.

| Method | API path                         | Access        |
| ------ | -------------------------------- | ------------- |
| GET    | `/api/admin/providers`           | Administrator |
| GET    | `/api/admin/providers/:id`       | Administrator |
| POST   | `/api/admin/providers/:id/reset` | Administrator |

Provider records use `provider:health:<providerId>` keys. Prefer the admin view
or read API to direct Redis editing, which can bypass the circuit's atomic
updates. See [Public transit](../features/public-transit.md) for feed/import jobs.

## Metrics

The transit and routing provider chains are instrumented with **OpenTelemetry**
and exported in **Prometheus** text format. Alongside each provider-health write,
the orchestrator bumps two transit instruments:

- `transit_provider_calls_total`: a counter, one increment per provider call.
- `transit_provider_call_duration_ms`: a histogram of per-call latency.

Both carry the same labels: `provider_id`, `method` (the orchestrator operation),
and `outcome`, a closed set of `ok`, `empty` (succeeded but returned nothing),
`error`, and `skipped` (the call was pre-empted by a health cooldown, a capability
mismatch, or a bounding-box miss). No label carries user input, so the series
cardinality is bounded by your provider catalogue.

Routing requests add these instruments:

- `routing_requests_total` and `routing_request_duration_ms`: request count and
  end-to-end latency, labelled by provider, mode, operation, outcome, live-traffic
  use, and closure avoidance.
- `routing_route_count` and `routing_alternate_count`: the number of routes the
  selected provider returned, and the number beyond the primary route.
- `routing_traffic_delay_seconds`: the signed live-duration minus baseline-duration
  delta. Negative values mean the live route was faster than its baseline.
- `routing_baseline_available_total`: whether the provider returned a usable
  baseline duration for comparison.

For a deployment-level smoke test, run `pnpm check-routing-canaries` from a
source checkout (it is a repository script, not part of the CLI). It checks
stable endpoint pairs and only asserts route availability, usable durations, and
the minimum route count; it deliberately does not require a live route to be
slower than its baseline or require every graph to produce the same number of
alternatives. Set `ROUTING_BASE_URL` to probe a non-public deployment.

Air-quality instruments are listed under [Air-quality metrics](./integrations-administration.md#air-quality-metrics). Configure your scraper for:

```
GET /api/internal/metrics
```

:::warning[Keep the metrics endpoint internal]
The route declares internal metadata but does not enforce an application
session or token. Its bounded labels exclude user input, but reveal provider
topology and request volumes. Restrict it to the monitoring network. The bundled Traefik configuration rejects
`/api/internal/*` from outside that network with HTTP 403 via the
`internal-deny` middleware. If you want external scraping, add a separate
authenticated route rather than removing this middleware.
:::

A Grafana dashboard template ships in the repo at
`infra/docker/dashboards/transit-providers.json`, with calls per second by provider
and outcome, latency percentiles, windowed failure rate, and a count of currently
cooled-down providers. Point a Grafana at a Prometheus that scrapes the endpoint
above and import the JSON.

## Live road conditions in the routing graph

The Data Manager live-traffic cycle reads the installed `road-conditions-feed`
provider (such as the
[OpenConditions extension](./community-extensions.md#example-openconditions)),
resolves road events to Valhalla edges and publishes bounded application
evidence. Its default schedule is `TRAFFIC_LIVE_CRON=*/2 * * * *`.

Road-event overrides default to `TRAFFIC_ROAD_CONDITIONS_MODE=shadow`: the cycle
evaluates candidates without writing their closures or speed caps. Enabling
`active` changes routing behavior. Verify source rights, policy, graph identity,
capacity and failure recovery in an isolated deployment before enabling it.
Live-speed writes have their own source evidence and lease handling.

### What the writer puts into the graph

In active mode, eligible car closures produce closed edge records and mandatory
speed limits cap applicable live speeds. A closure takes precedence; the lower
of two caps wins. The writer requires current routing evidence, allowed source
policy, applicable vehicle/effect semantics and a complete span mapping. Crowd
reports also need routing eligibility. Ambiguous bindings and unresolved partial
events remain display/fallback evidence.

Each write has a bounded lease, graph generation and engine-boot identity.
Road-event validity is also bounded by source, policy and effect deadlines.
The cycle renews leases when needed; expired snapshots expose no applied IDs or
receipts. A recent timestamp alone does not prove that a returned route consumed
the write.

### Shortcut edges

Valhalla contracts chains of regular edges on its highway and arterial levels
into single shortcut edges. Its bidirectional search (every depart-now car or
motorcycle route with two waypoints) and its cost matrix travel a shortcut
instead of the edges beneath it once they are far enough from both ends of the
trip, and read the shortcut's own record in `traffic.tar`. A closure or jam
written only to the regular edges is invisible to them there.

The writer therefore gives each shortcut above a written edge a record of its
own in the same cycle:

- closed when any edge beneath it is closed
- otherwise the speed at which the shortcut takes as long as its edges do,
  counting a measured edge at the speed its record holds and an unmeasured one
  at its own graph speed
- no record while none of its edges carries a live value

That speed equals the edges' travel time where Valhalla takes live speeds in
full. Valhalla fades live speeds out over the first hour of a trip and blends
in other speeds edge by edge, so further into a trip a shortcut's cost only
approximates that of its edges.

The shortcuts come from the graph tiles beside `way_edges.txt`. Every
way-to-edge map refresh recovers them for the covered edges and stores them in
`traffic/shortcut_edges.json`, bound to the map written by the same refresh and
to the graph generation in `traffic-generations.json`. A map without a matching
index still serves regular edges. That is the case for a map written by an
older version, after a refresh that could not read the tiles (which also
removes the previous index), and once the graph's generation changes, as it
does when predicted traffic is applied. The cycle then logs
`no shortcut index for the way→edge map` and asks for a refresh: at once, an
hour later, then at doubling intervals up to a day.

A closure counts as applied only when a search on a shortcut is turned away
too. It is written but not reported as applied when its shortcut record cannot
be written, or when it lies on the highway or arterial level while no index
matches the map. A few shortcuts cannot be traced back to their edges, as in
Valhalla itself; the refresh logs their number as `unrecovered`. Their records
stay empty, and a closure on an edge that may lie under one is likewise written
but not reported as applied.

Predicted speeds are baked into regular edges only. Where live speeds do not
apply, a search that travels a shortcut costs it at the shortcut's own graph
speed.

### How a closure is narrowed to the edges it really covers

The cycle traces each bound span through the configured Valhalla
`/trace_attributes` endpoint and cross-checks returned edges against the current
way-to-edge map and direction.

- A resolved span uses its verified edge subset.
- Only a proven full-way span (`startFraction: 0`, `endFraction: 1`) can use the
  complete directed-way map without a trace.
- An unresolved partial span keeps the entire observation unapplied. It does
  not fall back to closing the whole way.

The trace cache lives at `traffic/span-edges-cache.json`. Its keys bind graph and
source revisions. Negative traces are cached; transport failures and work skipped
by the tracing dispatch budget are retried on the next cycle. The default
30-second budget bounds new dispatch, while an already dispatched request keeps
its own timeout. Lifted spans are pruned when current feed evidence is available.

### The applied set

Read `GET /traffic/conditions/applied` on Data Manager from the trusted service
network, using a caller's `Authorization: Bearer` token. The running Data Manager requires authentication for this route; from the host,
use the CLI's token in `infra/docker/secrets/data-manager-host-cli-token`. Do not publish it as an anonymous monitoring endpoint.

The response includes mode, write ID, engine boot, graph generation, policy
revision, expiry, per-effect receipts, `writtenAt` and applied observation IDs.
Before the first successful cycle, `writtenAt` is null. Without the traffic
subsystem the endpoint returns 501. Expired leases return empty receipts/IDs.

The routing integration reads this snapshot with a two-second timeout, no
reusable cache and a bounded response size. It compares each route's Valhalla
traffic proof with the write/engine/graph IDs, current policy and complete
per-effect receipts. Source revision, intended spans, licence and attribution
must match. Missing or expired proof retains the fallback/limited assessment;
an ID appearing in a writer response alone is insufficient.

The engine's proof proxy also proves `trace_attributes` requests. For each
proven depart-now car or motorcycle route, the Valhalla provider walks every
leg's own shape (`shape_match: edge_walk`) and reads each edge's current speed.
The route's live-speed coverage counts only when every trace carries proof of the
same write, graph generation and engine boot as the route. Coverage is complete
when every edge carried a current speed; the writer puts one only on edges with a
measured speed, and a road-event cap only lowers it. A route consists of regular
edges, so a shortcut record never counts towards coverage. A failed or unproven trace
leaves coverage unknown and does not fail the route. Until the engine runs a
watchdog that proves traces, no route carries coverage.

The [Coverage & freshness](./coverage-freshness.md) sidecar remains historical
publication evidence and does not carry the route's serving-process proof.
A successful graph-write row cannot by itself qualify traffic-aware routing.

### Log lines to watch

Open Data Manager's **Logs** drawer or run
`openmapx services logs data-manager`.

| Message or field                                                     | Check                                                                                                                             |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `traffic-live: conditions applied`                                   | `mode`, candidate/written edges, unresolved edges and applied-condition counts; shadow candidates do not prove active application |
| `skipped`, `ineligibleReasons`, `withheld`                           | Why conditions produced no edge: see [Why a closure is not applied](#why-a-closure-is-not-applied)                                |
| `traffic-live: span tracing`                                         | `unanswered`, `negative`, `skippedBudget`, cache hits and exact/full-way counts                                                   |
| `graph generations unavailable or changed; withholding live effects` | Engine identity and graph/map maintenance state                                                                                   |
| `span tracing failed; partial spans remain unapplied`                | Valhalla reachability and trace responses; partial spans stay unapplied                                                           |
| `bound ways missing from way→edge map, scheduling refresh`           | Graph/feed vintage; refresh is limited to at most hourly                                                                          |
| `traffic-live: cycle complete`                                       | `shortcutEdges` written this cycle; `shortcutIndex` is the number of indexed shortcuts, or `missing`                              |
| `no shortcut index for the way→edge map`                             | Shortcut edges get no live traffic until a refresh succeeds; see [Shortcut edges](#shortcut-edges)                                |
| `ways-to-edges: shortcut index failed`                               | Data Manager could not read the graph tiles under `valhalla/osm-pbf/valhalla_tiles`; check that they exist and are readable       |
| `conditions classification failed, writing no overrides`             | Classification failure; do not infer closures from live-speed success                                                             |
| `span cache save failed`                                             | Persistence permissions; a restart will lose unsaved cache state                                                                  |
| `skipped out-of-range edges (traffic.tar/waysToEdges mismatch)`      | Rebuild the graph-associated traffic/map artifacts through the normal maintenance workflow                                        |
| `Traffic worker paused for Valhalla maintenance`                     | Graph maintenance is running; Valhalla and the traffic worker resume when it ends                                                 |
| `Traffic worker still paused for Valhalla maintenance job`           | The maintenance is no longer running: see [Graph maintenance pauses](#graph-maintenance-pauses)                                   |

### Why a closure is not applied

Each `traffic-live: conditions applied` line counts every condition that
produced no edge under one `skipped` cause:

- `binding`: the binding is not `exact` or `likely`; it stays display-only.
- `crowdNotEligible`: a crowd or federated report not yet corroborated.
- `noEffect`: nothing a car's edge costing carries, such as a lorry rule,
  an advisory limit or a width limit.
- `ineligible`: the routing decision refused it. `ineligibleReasons` counts
  each reason, so one condition can appear under several. `unverified_rights`
  means a needed permission (derived use, retention, commercial use) is
  `unknown`, for example because no one has checked the publisher's licence
  statement, while the data-use policy excludes grey-area sources;
  `non_commercial_source` means the licence forbids commercial use while the
  policy excludes non-commercial sources; `rights_denied` means the licence
  forbids derived use or retention; `missing_attribution` means the credit the
  licence asks for is missing; `action_not_routable` means the publisher marks
  the action requested, rejected or approved but not yet carried out.
- `incompleteSpans`: a span whose way is missing from the way→edge map (it is
  also counted in `missingWays` and schedules a refresh) or whose partial span
  traced to no edges.

`withheld` names why no condition was classified at all this cycle:
`graph_unattested` (the engine's graph and traffic extract are not attested:
briefly after any Valhalla restart outside coordinated maintenance, until the
engine serves and its tiles are hashed against the withdrawn manifest, and
until the extract guard rebuilds and re-attests them if the tiles changed;
Valhalla's log reports the check as `Traffic graph manifest after uncoordinated
start: restored`, or `changed`, `invalid` or `unverifiable` before a rebuild),
`policy_unavailable`,
`policy_lease_ending`, `conditions_unavailable` or `conditions_stale`; it is
`null` when classification ran.
`endingBeforeRenewal` counts conditions left out because they end before the
next lease renewal.

### Graph maintenance pauses

Rebuilding the traffic extract or applying predicted traffic is graph
maintenance. The operations agent stops Valhalla, writes
`infra/docker/data/valhalla/osm-pbf/.traffic-maintenance.json`, runs the
Valhalla tools and starts Valhalla again. While that fence file exists, Data
Manager keeps its service stopped (its health check fails) and logs
`Traffic worker paused for Valhalla maintenance`. A rebuild takes a few
minutes. Data Manager checks and rebuilds the traffic extract only when an
installed service provides the road-conditions feed, because only the traffic
writers use it; without one, Data Manager logs `traffic-extract: startup check
skipped (no road-conditions feed service installed)`. When no Valhalla
container exists, the operations agent completes a requested rebuild without
changing anything and reports it as skipped.

If the agent itself is stopped during maintenance (an update recreating it, a
crash or a reboot), its next start releases the fence and logs
`Released the Valhalla traffic maintenance fence of interrupted job`. Data
Manager then requests a fresh maintenance, which starts Valhalla again.

Maintenance that failed on its own keeps the fence, and Valhalla stays stopped.
The agent's next start logs `Kept the Valhalla traffic maintenance fence` and
Data Manager repeats `Traffic worker still paused` every 30 minutes. Car,
walking and cycling routes served by Valhalla fail or fall back to another
router meanwhile. To recover:

1. Find the failure in `openmapx services logs ops-agent` (the
   `valhalla.traffic.maintain` entry) and repair its cause, such as a full disk
   or a damaged graph.
2. Move the fence and the generation manifests aside, so Data Manager requests
   a full rebuild:

   ```bash
   cd infra/docker/data/valhalla/osm-pbf
   mv .traffic-maintenance.json .traffic-maintenance.failed.json
   for f in traffic-generations.json traffic-generations.unverified.json; do
     [ -e "$f" ] && mv "$f" "$f.withdrawn"
   done
   ```

3. Within seconds Data Manager logs `Traffic worker resumed` and
   `traffic-extract: building`. Valhalla is healthy again once the agent logs
   the `valhalla.traffic.maintain` result `success`.

### Closures on a planned trip

A car trip with a departure or arrival time cannot use the live-traffic
closures, which hold only for now. With closure avoidance on, the routing
integration asks Data Manager's `GET /traffic/conditions/closures` for the
bound closures in force at the trip's time, and plans again around those the
route travels, closing only the closed direction. The route's road-condition
reasons then say what happened:

- `planned_closures_avoided`: the route was planned around one or more of them.
- `planned_closure_on_route`: a route still travels one (availability
  `limited`), for example when the exclusion budget ran out.
- `planned_closures_unrepresentable`: a closure had no geometry to exclude.
- `planned_closures_unavailable`: Data Manager answered no current set.
- `planned_closures_shadow`: in shadow mode a route travels one; nothing was
  excluded.

For upstream failures, inspect the configured stale window
`TRAFFIC_CONDITIONS_STALE_MS` and the source/policy expiry. Old conditions are
not permitted to extend expired routing evidence. Repeated missing ways,
negative traces or mismatched generations require investigation even if other
cycle counters look healthy.

### Verifying edge closures end-to-end

Use an isolated, representative dataset and synthetic route coordinates:

1. Confirm fresh source evidence, authoritative policy and a known closure
   applicable to ordinary cars at the test time.
2. Check the cycle's mode. Shadow results cannot prove a written closure. For an
   approved active-mode test, inspect complete, unexpired receipts and the
   matching engine/graph identity.
3. Route across the closure and compare with a controlled request that uses
   `ignore_closures`. Inspect route geometry and traffic proof as well as summary
   distance/time. Equal summaries alone do not establish the cause.
4. Route on the same way outside a partial closed span. Confirm that unrelated
   edges remain usable; unresolved partial spans must not produce whole-way
   closure.
5. Exercise expiry, feed failure and engine restart. Confirm that expired or
   mismatched proof cannot claim current application and that fallback behavior
   remains available.

A writer log, a stored receipt or a mocked test is narrower evidence than this
runtime drill. Record the source/graph revisions, test time and actual observed
route behavior. Do not claim production acceptance from a source inspection.

## Audit log

Administration handlers record supported mutations in `admin_audit_log`. Open **Activity → Audit Log** to inspect actor, target, action and time. Audit writes are generally best effort, so the trail is not a guarantee that every host or database action was recorded.

Each entry captures the **action** (a dotted name like `service.restart` or
`user.role.change`), the **actor** (the admin user, resolved to name and email),
the **target** (type and ID), a **details** blob with action-specific context, the requester's **IP
address**, and a timestamp. Filter by action (grouped by subsystem), by target
type, or search by target id; destructive and auth-related actions are color-coded
so a ban or a credential deletion stands out.

Action names follow one rule, `<area>[.<object>].<verb>`: an imperative verb, a
singular object and `snake_case` inside a segment, for example
`integration.config.update`, `user.session.revoke` or `service.image.pull`.
Each action records one target type (`service`, `user`, `transit_source`, …),
and the database refuses an action or target type outside that list.

The server writes the trail independently of the client. Its operational limits are:

- **CLI actions are recorded too.** The `openmapx` CLI calls admin endpoints as
  the operator's administrator session, so its actions name that administrator.
  See [Host CLI access](./admin-panel.md#host-cli-access).
- **A failed write never breaks the action.** If the audit insert fails, the error
  is logged and the underlying operation can still complete.
- **Retention is bounded.** A daily prune deletes entries older than
  the audit-log retention (default 365 days), so the table doesn't grow without
  limit on a long-lived instance. Set it at `/admin/privacy-setup` or with
  `RETENTION_AUDIT_LOG_DAYS`; the privacy page and data-access reports state the
  configured period. Deleting an account
  removes it from the entries that name it, with the IP address and browser of
  its own actions.

The **Jobs** tab lists running and recently finished background operations with their logs.
Only queued and running application jobs can offer cancellation. An extension
install with an unfinished rollback requires recovery instead. An integration
reload can be cancelled only while queued. When it starts, live Activity
receives a new snapshot with `cancelable: false`. Cancellation returns HTTP 409. At startup or after an abandoned claim expires, the API
marks the reload interrupted without replaying it.
A successful cancellation request records intent. A running job can remain
`cancel_pending` until the API confirms its operations have stopped. A direct
stop, restart (including a core service) or data operation cancelled before
admission ends without dispatch. This also applies to a bulk stop or restart
cancelled before its first service reservation. If the
database was unavailable when diagnostics, backup copy or verification ended,
the runner marks the abandoned job interrupted after its lease expires.

A daily prune deletes finished admin jobs after the admin-job retention (`RETENTION_ADMIN_JOB_DAYS`,
default 30). Finished data-manager jobs, with their stages and the account that started
them, are deleted 90 days after they finished; this period is fixed and matches
the privacy catalogue. A finished job that the Data Manager has not yet cleared
of its control records, for example while it is stopped, is kept until then but
loses the account at 90 days. The transit page no longer shows a last sync older
than that. Jobs that are still running are never pruned, and neither are jobs
that a pending data-subject request still needs. Between them, the audit log tells you
the _intent_ of every admin action and the jobs view shows the _execution_.

The Jobs tab also lists every run of a task an integration scheduled, with the
caption "Scheduled task", the actor "Scheduled" and the name
`<integration>: <task>` (the raw `<integration-id>:<task>` once the integration
is no longer installed). A run is `running`, `succeeded` or `failed`; the
details of a failed run give the reason, such as `deadline exceeded` when the
task outlasted its deadline, or `interrupted by restart` when the API stopped or
crashed during the run. Task runs have no log and cannot be cancelled. Any
integration reload aborts every task run in progress, not only those of the
integration that changed. Finished task runs are deleted 30 days after they
started; running ones are never pruned. They hold no account data.

Application job details are pushed to the browser over Server-Sent Events
(`GET /api/admin/jobs/<id>/events`). Every event carries a per-job cursor; when
the browser reconnects it resends the last cursor it saw and the API replays
what it missed from a bounded in-memory window, or sends a fresh snapshot when
that window has expired (for example after an API restart). If the stream keeps
failing the view falls back to polling. `GET /api/admin/jobs/stream-metrics`
reports active streams, reconnects, backfilled events, snapshot fallbacks,
slow-consumer disconnects, and job handler durations. `maxPublishLagMs` is the
largest elapsed time from an event's publication to its server-side stream write,
including reconnect backfill; it does not measure network or browser delivery.
`handlerDurations` provides count, total milliseconds and maximum duration.
`handlerDurationMs` provides cumulative histogram counts with inclusive upper
bounds of 100, 1,000, 10,000 and 60,000 milliseconds; the final `null` bound includes
all durations, including overflow. Metrics describe the current API process and
reset on restart. Data-manager jobs are written by a separate process and keep
polling.

## Where to go next

- **[Admin panel](./admin-panel.md)** — the Overview dashboard and how access is
  gated.
- **[Services administration](./services-administration.md)** — container
  lifecycle and the per-service log drawer.
- **[Public transit](../features/public-transit.md)** — the transit pipeline the
  provider-health table belongs to.
- **[Users and access](./users-and-access.md)** — the roles and accounts the audit
  log attributes actions to.
- **[Backup and restore](./backup-and-restore.md)** — protecting the database the
  audit log and persisted logs live in.
- **[Configuration](../install/configuration.md)** — `TRAFFIC_LIVE_CRON`,
  `TRAFFIC_CONDITIONS_STALE_MS` and `TRAFFIC_VALHALLA_URL`, the knobs behind the
  live road-conditions cycle.

### Configuration-only jobs

Compose generation, image staging and backup pruning use
retained Activity jobs. A lost response should be retried with the same request
key. Pending observation means the original outcome is still being checked; it
does not authorize a replacement operation. A generated revision can be committed
while hardlink application fails, and generation alone does not restart containers.

Clearing a release pin never queues an Activity job. The admin API refuses
this request on every installation. On a source installation, follow the
[checkout procedure](./platform-configuration.md#clear-the-release-pin)
and run `pnpm openmapx compose release --clear` from the checkout.
