---
impacts: [breaking, migration, operator-action]
---

## What changes

**Activity filters and actors.** Activity can filter jobs by their source and exact
type, including scheduled integration task types such as `demo:refresh`.
`GET /api/admin/jobs` accepts the same `source` and `type` filters. Application
jobs expose a nullable `initiator` (`watchdog` when applicable), and jobs without
a user show Watchdog or System. Failed application jobs link to their originating
administration page to start a fresh operation with its normal confirmations.

**Structured checks.** `openmapx check --json` prints the checks as one JSON
document, `{"checks": [...]}`, on a single stdout line. Each check has an `id`
(`env.owner`, `env.mode`, `deployment.state`, `service-files`,
`integrations.unloaded`, `deployment.user`, `logging.mode`, and per service
`service.state:<id>`, `service.health:<id>`, `service.probe:<id>` and
`logging:<id>`, per filesystem `storage:<filesystem>`), an optional `service`,
a `status` (`pass`, `warn` or `fail`) and a `message` of at most 500
characters. It exits 0 whatever the checks found and 2 when the stack's
containers cannot be listed. `openmapx check` without `--json` prints its table
and exits as before, and now also reports the free space and inodes of the
data, backups, state and Docker filesystems and running containers that log
with `json-file` without `max-size`. Storage and logging problems print as
warnings (⚠); passing storage results print as information.

The operations agent's `system.diagnostics` now runs `openmapx check --json`
and returns those checks, each message redacted, instead of an empty list; the
result holds up to 1,024 checks. The Health page renders their ids, statuses and messages.

**Container log rotation.** Every rendered container now logs with Docker's
`local` driver, rotated at 20 MB per file and 5 files, instead of Docker's
non-rotating `json-file` default. The six built-in services that set their own
`json-file` rotation (BRouter, Dawarich and its Sidekiq worker, MOTIS, MOTIS
staging and Overpass) use the same default now. A community service whose
manifest sets `logging` (the elevated `logging` grant, refused until its
installation approves it) keeps that block; every other service gets the
default. The new `.env`
setting `OPENMAPX_CONTAINER_LOGGING=daemon` writes no log settings, so the Docker
daemon's own default applies; the operations agent receives it with the other
deployment settings. A value this release does not know also leaves the driver to
the daemon, and the new check `logging.mode` warns about it.

A container keeps the log driver it was created with. Each existing container
moves to the `local` driver when it is recreated, for example when an update
replaces it, by **Apply changes** (or **Start** for a stopped service) on its
service page, or by `openmapx services update <id>`; Compose sees the changed
configuration and recreates it. The service page never replaces the database
(`postgis`), the cache (`redis`), the control plane (`api`, `ops-agent`, `traefik`) or
`data-manager`: these move when an update replaces them or through
`openmapx services update <id>` on the host. Recreating `postgis` restarts the
database. Until then `openmapx check` warns `logging:<id>` for each running
container that still logs with `json-file` without `max-size`. Service logs, the
logs stream and the diagnostics report read through `docker logs`, which reads
the `local` driver.

**Health page.** System → Health replaces Diagnostics at `/admin/system/health`;
the old address `/admin/system/diagnostics` redirects there permanently. The
old host-readiness panel (Docker, Compose, host checkout) is no longer shown
there. The page shows one storage bar per filesystem,
shared paths, free bytes and inodes, with links to Data and Backups. **Run
checks** shows the latest successful diagnostics checks; **Create report** adds
a filtered report. Its preview shows section availability, omissions and
included service logs from `reportSummary`, and **Download** opens the audited
report route. Both actions wait while a diagnostics job is active. English and
German are available; an unavailable agent leaves storage unavailable and the
last results readable.

**Diagnostics admission.** Diagnostics jobs run outside the maintenance slot
and the runner's two regular job slots, so an update, backup or busy data
build does not hold up a diagnostics request. Only one diagnostics job may
be queued or running at a time, including across API processes. The diagnostics
request accepts an optional boolean `report` flag, defaulting to `false`.

**Report collection and download.** Setting `report` to `true` collects the
filtered report in the API. Each section has a 30-second deadline; checks have
five minutes. A section that fails or times out is marked unavailable while
the other sections remain. The host section holds the processors, memory and
Docker version, and each running service carries its CPU and memory use and
memory limit; without a statistics sample the host reads as unavailable and the
services keep their other facts. SMTP counts as configured only when a
host is configured; provider credentials are checked without decrypting them.
Activity details and job events carry a small `reportSummary` with the byte
count, section availability, omissions and service log names. The full report
is retained with the job and is available only through the audited administrator
download at `/api/admin/system/diagnostics/:jobId/report`. Downloaded reports
remain readable as opaque JSON after a rollback to an older release.

**Service statistics.** The operations agent has a new read, `services.stats`:
one `docker stats` sample of the registered services' running containers
(CPU percent, memory in bytes and the memory limit, null for a container
without one) with the host's processors, memory and Docker version. The new
administrator route `GET /api/admin/services/:id/stats` answers
`{ cpuPercent, memoryBytes, memoryLimitBytes, at }` for one service, 404 for an
unknown service or one without a sample (a stopped container), and 503 when
the agent cannot sample. The API keeps one sample for up to 30 seconds, and
the services list, service detail and diagnostics report share one
`services.inspect` reading for up to 10 seconds, so a service's state can lag
the agent by that long.

**Services pages.** The services list refreshes every 30 seconds while its
browser tab is visible and says when it was last updated. Each row shows a
drift chip when the container differs from the current configuration (changed
configuration, changed image or no container) and the restart count when
Docker has restarted the container. A service's Overview tab shows when the
container started, its restarts, and its CPU and memory use against the limit,
read when the tab opens and on **Refresh statistics**, with the reading's age.
An unverified container is explained there, with the action that recreates it.

**Stored application logs.** `GET /api/admin/logs` accepts `store`: `memory`
(the default, every level since the API last started, as before) or `stored`,
the warnings and errors kept in the database for `retention.serverLogDays`
(30 days by default). Stored mode applies the same level, source, time and
search filters and paging, newest first; its search matches the message only,
and `sources` lists the sources of the last 30 days. The Application logs tab
switches between "Since last restart, all levels" and "Stored warnings and
errors"; stored mode does not poll, and **Refresh** reloads it.

**Service log download.** `GET /api/admin/services/:id/logs` accepts
`download=true` together with `follow=false` (anything else answers 400
`Download needs follow=false`) and answers the same snapshot, redacted by the
operations agent as in the panel, as an attachment named
`<id>-<UTC yyyymmddThhmmssZ>.log`. Each download is recorded as
`service.log.read` like any other read and is limited to 12 a minute per
administrator. The Logs tab has a **Download** button for the selected number of lines.

**Shared diagnostic filtering.** Core now provides one filter for service logs
and free text used by diagnostics and notifications. It keeps only the useful
pino fields for API and data-manager logs, drops request and database-detail
lines, and excludes all logs from geocoders, dawarich and local-ai. It replaces
recognised secrets, personal data, instance paths and configured domains with
placeholders, including JSON credentials, cookies, age identities and encoded
coordinates. Oversized log lines are dropped before parsing or matching.
Notification callers can also remove links from titles, including bare domains.
Control characters become separators before filtering; IP addresses with ports
and hemisphere coordinates are redacted. Notification titles retain version
numbers, file names and ordinary words while removing recognised links.
Free-text personal names outside the dropped lines cannot be recognised
reliably; review reports before sharing them.

**Diagnostics report format.** Core defines the diagnostics report, a JSON
document with `format` `openmapx-diagnostics` and `formatVersion` 1. It holds
the instance's release and images, the host, the services, the checks,
storage, attention items, failed jobs of the last 30 days (at most 50),
extensions, the update and backups summaries, up to 200 log lines of each
failing service, up to 500 API warnings and errors from the last 24 hours, and
an `omitted` list of what was cut or unavailable and why. Every field is chosen
in code, every free text passes the diagnostics filter and loses its links, and
image references keep their registry host only for public registries; a
section that cannot be collected reads `{ "unavailable": "<reason>" }`. The
document stays within 2 MiB: service log lines are shortened first, keeping the
newest, then API entries, and as a last resort the largest other section
reads `{ "unavailable": "too large" }`. Readers accept fields a later release
adds.

**`openmapx system diagnostics`.** The new command has the API collect the
report as the administrator's session, waits up to 10 minutes for the job,
downloads the report and writes it to `--out` (default
`./openmapx-diagnostics-<UTC time>.json`), readable by you only. It refuses an
existing file and writes nothing when the job fails or the report cannot be
read. With `--offline` it builds the same filtered report on the host without
the API or the database, for an instance whose API does not start: container
state, health, restarts and start time, statistics, storage, the checks without
deep probes, the failing services' log tails and the last update. The instance
section (release and images), attention, jobs, extensions and backups need the
API and read as unavailable, and the API log is empty. It redacts the `DOMAIN`
of `infra/docker/.env`, whatever the shell sets.

**Operations sweep.** The API runs a periodic task, `operations-sweep`, every
minute in one API process at a time. It counts consecutive good and bad readings
per attention key in the database, so an API restart or a restored database
keeps the counts, and raises or resolves its items only after sustained
readings. Monitoring pauses while an update, converge or revert runs, or while a
backup restore runs, unless that job waits for recovery. The daily retention run now
deletes acknowledged attention items that only needed acknowledging after
7 days, stored readings not updated for 7 days, and sent, failed or canceled
notification records after 30 days.

**Agent and service items.** On a self-hosted instance the sweep raises stored
attention items, with source `operations`, for the operations agent and the
services:

- `ops-agent-unreachable` (warning, critical from the fifth reading) after two
  minutes in which the agent could not be asked, timed out or refused the API's
  token or release. A busy agent or a pending configuration handoff is not
  counted. During an update, converge, revert or restore the agent is judged
  again once the job has run for an hour and the agent has not answered for
  thirty minutes, and an answer clears the item even while the job still runs.
- `service-unhealthy:<id>` after three unhealthy readings, or two while the
  container is restarting; a container that is still starting is not judged.
- `service-stopped:<id>` after two readings for `api`, `web`, `postgis`,
  `redis`, `traefik` and `data-manager`, and after 30 minutes for other
  services (info). A service an administrator stopped, alone or in a batch
  (including the services a failed batch stop did stop), and the staging MOTIS
  between transit builds are not reported; the administrator's stop is
  remembered after its job is pruned and ends once the service is seen running
  again, however it was started. Stopping a service also clears its
  `service-unhealthy` item.
- `service-unverified:<id>` after two readings of a container that fails the
  provenance check.
- `service-crash-loop:<id>` when the same container's restart count rises by
  three within ten minutes, cleared after 30 minutes without a restart.

The unhealthy and stopped items of the six core services are critical. Each
item clears after the stated number of good readings, and the items of a
service that is disabled or removed resolve at once. A service under a lease (a backup archiving it, a
build) and every service that depends on it are not judged while the lease's
deadline lies ahead.

**Activity.** Cancellation before admission now closes direct stops, restarts
(including core services) and data operations. Bulk stops and restarts can
also be cancelled before the first service reservation. Live Activity removes
the cancellation option when an integration reload starts. Requests to cancel
a running reload return HTTP 409. Abandoned reloads end as interrupted
without replay. Recovered bulk stops and restarts require a successful receipt
for each requested service. A late cancellation preserves the failed batch’s
completed, failed and remaining service IDs. Check the remaining services before
submitting another batch.

**Watchdog.** Docker restarts a container that exits, but not one that keeps
running while its health check fails. With `operations.watchdog` on (the
default), the sweep now queues the ordinary `service.restart` job, shown as
"Watchdog" in Activity, for a service whose `service-unhealthy:<id>` item is
open after three unhealthy readings, and raises the information item
`service-watchdog-restarted:<id>` with a link to the job. It restarts only a
service whose current container was healthy at least once, whose restart the
agent runs directly, and that is enabled. It never restarts the operations
agent, the API, Traefik, the Data Manager, PostGIS or Redis, a service with any
lease (expired or not) or a dependency under a lease, a service with a restart
already queued or running, and nothing at all while monitoring is paused, an
update is open, or an update, converge, revert or scheduled backup is queued
or running. The notice confirms queueing. Activity records `skipped: true`
if the job cannot confirm eligibility at dispatch. Skipped attempts count
toward the budget. Recovery follows admitted restarts without sending a
new request. An interrupted inspection or a confirmed missing reservation
leaves the next decision to the sweep. Each attempt needs three fresh
unhealthy readings. The limit is three attempts in 60 minutes. A restart
the agent refuses as busy ends immediately and uses no budget. A sweep
clears the matching notice while the job is within 60 minutes of creation.
Every other failure counts.
Three unhealthy readings after the last allowed attempt, the critical item
`service-watchdog-exhausted:<id>` is raised, and the watchdog leaves the
service alone until it has been healthy for ten readings, the setting is
turned off, or the service is disabled or removed. A watchdog restart that
waited in the queue does nothing when the service is no longer running by the
time it runs. The operations agent and `openmapx services restart` now also
refuse restarts while a `backup restore-instance` run is open, as they already
refused starting services. Such a refused restart shows as a failed job, and
the watchdog counts its refused restarts, so it may give up on a service until
the run is completed; the item then clears after ten healthy readings.

**Storage, job, integration and certificate items.** The sweep also raises:

- `storage-low:<filesystem>` (self-hosted only) at the filesystem's level,
  warning or critical, after two readings. The filesystem that holds the
  backups also warns when less than one and a half times the newest instance
  backup is free. The item clears after two readings with 10 % more free space
  and inodes than the warning thresholds, and its title names the paths that
  share the filesystem.
- `job-failed:<source>:<type>` (warning) when the newest job of a type that
  finished in the last seven days failed, with the error as detail and a link
  to the job. An acknowledged failure stays quiet until a later job of that
  type fails; a later success resolves it. Updates, converges, reverts, backup
  jobs, diagnostics, watchdog restarts and jobs closed by a backup restore are
  left to their own items.
- `job-recovery-required:<jobId>` (critical) for each application job that
  waits for recovery and each interrupted data job, naming
  `openmapx control status` and `openmapx control resolve`.
- `integration-unhealthy:<id>` (info) after five readings in which an enabled
  integration's health check reads down, cleared after three readings up. The
  sweep reads the health cache of the API process it runs in.
- `integration-task-failing:<id>:<task>` (warning) when the three newest runs
  of a scheduled task failed, cleared by a successful run.
- `tls-certificate-expiring` (warning below 14 days, critical below 3 days or
  once expired) and `tls-certificate-untrusted` (critical, a certificate issued
  by itself, such as Traefik's default certificate), read once an hour from the
  bundled Traefik on port 443 with the configured domain. The check is skipped
  for `localhost`, an IP address or a set `OPENMAPX_PROXY_NETWORK`, which the
  API container now receives.

The items of a disabled or removed integration, and the certificate items
where the check does not apply, resolve at once.

**One stored attention list.** `GET /api/admin/overview` no longer computes its
own attention entries per request. Its `attention` array now holds the stored
items exactly as `GET /api/admin/attention` lists them: each with `key`,
`severity` (`info`, `warning` or `critical`), `source`, `title`, `detail`,
`action`, `clearance`, `acknowledgedAt`, `raisedAt` and `updatedAt`, most
severe first. The items from updates, backups and extensions appear there
beside the operations items. The entries with `type`, `message`, `target` and
`job` are gone, and so are the computed `control_plane_unavailable`,
`missing_credentials`, `health_check_failed`, `job_failed` and
`service_unhealthy` entries: the operations sweep raises the agent, service,
job and integration items after sustained readings, and missing credentials
keep their own credentials summary. A failed job therefore no longer appears
twice. `systemHealth` keeps its shape and now follows the stored items: `down`
with a critical item, `degraded` with a warning item, counting every listed
item except information items, an acknowledged item whose cause remains
included. `services.unhealthy` counts the open `service-unhealthy:` items.
A failing integration health check, or an integration that failed to load, no
longer changes `systemHealth`: a failing health check appears only as the
information item `integration-unhealthy:<id>` after five readings, and
`integrations.unhealthy` still gives the live count. The
Overview shows each item's title and detail as the server wrote them, with its
action's link. The header bell and Overview sidebar entry share a count of
unacknowledged warning and critical items, coloured by the highest severity.
The bell opens up to eight items, showing waiting items first, and links to the full overview list.
Each row shows its source, age, expandable detail and action. **Acknowledge**
mutes a condition item and moves it into the collapsed acknowledged section;
notices that only need acknowledgement disappear. The header list polls
every minute while visible, pausing while a form dialog is open. Initial
reads and refreshes after acknowledgement or an observed job settles remain
available, including when an administrator has unsaved drafts. English and
German are available.

**`openmapx attention`.** The new command lists the stored items through the
administrative API as the administrator session (`--session-file`, as for
`system diagnostics`): a table of severity, key, title, when the item was
raised and when it was acknowledged, or with `--json` the API's response body
`{"items": [...]}` on one line. It exits 1 when the session file is refused,
the API answers with an error or cannot be reached.

`openmapx backup restore-instance` runs the checks in its own process in its
last step and records the ids of the failed checks in
`infra/docker/state/restore-instance.json`, or a one-line reason when they
could not run. The step still never refuses.

**Operational notification queue and settings.** Warning and critical attention
items, including Updates, Backups and extension items, now enqueue email and
webhook notifications in the transaction that raises or escalates them, due five
minutes later. This includes items raised at the first install. Enqueue failures
leave the attention item stored. Repeated unchanged or text-only updates do not
queue more messages, and a delivery-failure item excludes its own channel.
The Operations settings group adds `operations.notifySeverity` (`warning`,
`critical`, `off`, default `warning`), `operations.notifyEmail` (default `true`),
`operations.notifyWebhookUrl` (secret, empty by default), and
`operations.watchdog` (default `true`), with matching `OPERATIONS_*` environment
variables. The baseline includes these setting keys.

**Notification delivery.** The API's periodic task `attention-notifications`
runs every 30 seconds and applies the settings when a notification is due. It
cancels a notification when its item is gone, acknowledged or downgraded, when
the item escalated inside the delay (one message is sent at the higher
severity), when the severity is below `operations.notifySeverity` or the
channel is off, when the same key was sent on that channel within 24 hours at
the same or a higher severity, when it is due more than 24 hours ago, or when
it was created before the latest restore from a backup. A service that flaps
therefore sends nothing, and a key that flaps for a day sends at most one
message per channel. Nothing is sent when an item resolves. All due
notifications of a channel go out together: one mail to every administrator
who has an address and is not banned, in the instance's default language, with
one line per problem (severity and title, links and personal data removed,
never the detail) and a link to `https://<DOMAIN>/admin`. Mail is recorded in
the disclosure ledger as `admin-operations-alert`. A failed or partial send is
retried after 1, 2, 4 and 8 minutes. A batch counts as sent only when every
mail of it was accepted, so when one administrator's address is refused, the
other administrators receive the same message again on each retry, up to five
times. After the last retry the dispatcher raises
`notification-delivery-failing:<channel>`, notified only on the other channel,
and the next successful batch on that channel clears it, as does turning that
channel or all notifications off. Without a recipient
the mail notifications are cancelled. While the notification settings cannot
be read, due notifications wait. The operations sweep raises the information item
`notifications-unconfigured` when notifications are on but neither mail is
configured and enabled nor a webhook is set.

**Notification webhook.** When `operations.notifyWebhookUrl` is set, each
batch is also posted there as one JSON document with `format`
`openmapx-attention`, `version` 1, a `batchId`, `sentAt`, a one-line `message`
(`OpenMapX: 2 problems need attention. <title>. <title>.`) and `items`, each
with the notification's `id` (stable across retries, so a receiver can drop a
repeat), `key`, `severity`, `title`, `url` (`https://<DOMAIN>/admin`, or
null while `DOMAIN` is unset) and `raisedAt`. Receivers can rely on these fields within version 1. The request
times out after 10 seconds and never follows a redirect; any answer outside
2xx, a 3xx included, counts as a failure and is retried like a mail. The URL may
name a private address, since an administrator entered it; only that host is
allowed, and the usual public-address rules still apply to everything else.
Neither the URL nor the receiver's answer is logged or stored: a failure is
recorded only as `http_<status>`, `timeout`, `refused` or `dns`.

**Test notification and the Notifications page.** Settings → Notifications
(`/admin/settings/notifications`) holds the four Operations settings, with the
webhook URL shown as a secret. **Send test notification** calls the new
administrator route `POST /api/admin/attention/test-notification`, limited to
one request every 15 seconds, which mails every administrator and posts one
item with key `test` to the webhook at once, outside the queue, and answers
`{ "email": …, "webhook": … }`, each `sent`, `skipped` (channel off, mail not
configured, no administrator address or no URL) or `failed`. The audit log
records each test with these outcomes as `attention.test_notification.send`.
A sent channel
clears its `notification-delivery-failing` item, which the page also shows
while it is open. When no mail provider is configured, the page says so and
links to the email settings; `GET /api/admin/settings` marks the Operations
group with `notices: ["mail-not-configured"]` then. English and German are
available.

**Compose never pulls.** Every rendered service now carries
`pull_policy: never`, so neither the CLI, the operations agent nor its helpers
let Compose pull an image while it creates or starts a container; each start
makes its images present through the one pull path first. A community image
that cannot be pulled without credentials fails the install, update or enable
of its extension before any of its containers starts, and the job's error is
the agent's own sentence: `The image <reference> of <extension> could not be
pulled without credentials. Community images must be publicly pullable.`,
followed by `Docker reported:` and Docker's first line with credentials
removed. The host CLI reports the same. `OPENMAPX_DOCKER_CONFIG_DIR` serves
only built-in images.

## Who is affected

The operations agent now acquires images through one explicit pull path before
starting containers. Community image pulls use an empty private Docker
configuration and never use the host's registry credentials. Community images
must be publicly pullable. Agent and core helper containers disable Docker's
implicit pulls, and a missing local image ID refuses the operation instead of
being treated as a registry reference. The `openmapx` CLI follows the same
path: `compose up`, `compose pull`, `services start` and `services update`,
database migrations, data builds, the deep probes of `check`, backup
archives, the backup restore test and `backup restore-instance` make their
images present first, and pull a community image without the shell's Docker
credentials, even when `DOCKER_CONFIG` or `DOCKER_AUTH_CONFIG` names them. A
missing image that cannot be pulled now stops the command before any
container is created or stopped. The restore test pulls the PostgreSQL image
its service file pins when that image is missing, and still reports
`image_missing` for a missing image ID.

Scripts that read `system.diagnostics` results or parse the output of
`openmapx check`, clients that submit diagnostics requests, and clients that
read `attention` or `systemHealth` from `GET /api/admin/overview`. Hosts that
set a log driver for every container in Docker's `daemon.json` get the `local`
driver on each container OpenMapX recreates. So do hosts whose log collectors
(Filebeat, Fluent Bit, Vector, Promtail) read Docker's `json-file` files under
`/var/lib/docker/containers`: the `local` driver writes a different file
format there, and those collectors stop receiving the recreated containers'
logs.

## Required action

A host that ships container logs through a driver set in `daemon.json` sets
`OPENMAPX_CONTAINER_LOGGING=daemon` in `infra/docker/.env` before updating. A
host whose log collector reads the `json-file` files under
`/var/lib/docker/containers` either sets `OPENMAPX_CONTAINER_LOGGING=daemon`
before updating and gives `daemon.json` its own limits, for example
`"log-opts": {"max-size": "20m", "max-file": "5"}` (with `daemon`, OpenMapX
writes no rotation for any container, including the six built-ins that rotated
their `json-file` logs before), or switches the collector to read logs through
the Docker API (`docker logs`).

Publishers of community extensions whose service images need a registry login
make those images public; logging the host in to the registry no longer lets
OpenMapX pull them.

Other installations need to act only for scripts and API clients. Scripts that
parse `openmapx check` output should switch to `openmapx check --json` and read
the document instead of the exit code. Clients of `GET /api/admin/overview` that
read `attention[].type`, `message`, `target` or `job` must read the stored item
fields instead, or use `GET /api/admin/attention` or `openmapx attention --json`.
Monitors that took `systemHealth` as a sign of failing integrations should read
`integrations.unhealthy` instead.
