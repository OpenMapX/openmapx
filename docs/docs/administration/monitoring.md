---
title: Monitor the instance and diagnose failures
description: Check the API and database from outside, trace an unhealthy service, set alerts and collect a diagnostic report.
---

# Monitor the instance and diagnose failures

| What you see                                  | Check first                                                                                                                     |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| The site or sign-in fails for everyone        | [API and database status](#external-uptime-check) from a second machine                                                         |
| A service is unhealthy or restarting          | [Needs attention](#the-attention-list), then [container logs](#service-container-logs)                                          |
| The API stopped after installing an extension | [Safe mode](./safe-mode.md)                                                                                                     |
| A job hangs or an update loses its connection | [Activity → Jobs](#jobs) and [host recovery](../install/upgrading.md#operations-whose-outcome-is-unknown)                       |
| A working feature is missing data in one area | [Coverage & freshness](./coverage-freshness.md), then [integration health](./integrations-administration.md#integration-health) |
| Requests skip a provider                      | [Provider health](#transit-provider-health)                                                                                     |
| A route crosses a reported closure            | [Road conditions in routing](#live-road-conditions-in-the-routing-graph)                                                        |

For a support request, [collect a report](#health-page-and-the-report) before restarting services. Restarting the API clears recent logs kept in memory.

## External uptime check

The instance cannot send alerts during a database, API or host outage. Run a check about once a minute from a separate machine with access to the site. Replace the hostname. This example needs curl and jq.

```bash
curl -fsS --max-time 15 https://maps.example.org/api/status |
  jq -e '.stale == false and .unavailable == false and
         any(.services[]; .id == "postgresql" and .status == "up")'
```

Require HTTP 200 and a result of `true`. Alert on timeout, an invalid response or a failed condition. PostgreSQL can be down while the endpoint still returns HTTP 200. If a refresh fails, `stale: true` identifies a previous reading up to five minutes old. After that the API responds with HTTP 503 and no services.

Open `/status` to see dependency response times. A missing configuration can explain an unconfigured SMTP check, even when another mail provider works. Integration results come from background checks. Refreshing this page does not test the providers again. The public response omits target URLs and error details. Administrators can use `/api/admin/status` for those.

### When a part of the instance is down

Run these commands from the instance directory as its owner.

```bash
openmapx services status
openmapx check
openmapx control status
openmapx services logs api --tail 100
openmapx services logs postgis --tail 100
```

`openmapx check` names every selected service that is not running and exits with a nonzero code. `openmapx services status` lists stopped containers too, but not services that were never started.

If the host works but public access fails, check DNS, the certificate, proxy logs and [network exposure](../install/managing-services.md#check-network-exposure). If the API cannot start, collect [offline diagnostics](#health-page-and-the-report). If PostgreSQL is down, admin sessions and internal monitoring also stop. Check space, permissions and database startup messages before attempting a [restore](./backup-and-restore.md#restoring).

If Admin shows missing or stale host status, check the [watchdog timer](#set-up-the-watchdog-timer). From the instance directory, run `openmapx services recover-due` as the deployment account. This updates service health, free space, backup policy and release information. It can also restart unhealthy services under the watchdog policy. If the reading is three minutes old or newer than the API clock, Admin treats it as unavailable. Data Manager refuses an Overture import without a fresh PostGIS capacity reading. Restore the timer and retry the import.

## Needs attention {/* #the-attention-list */}

Open **Admin → Overview → Needs attention** or the bell. Follow the link on the item to its source. For scripts, [authenticate the CLI](./admin-panel.md#host-cli-access) and use `openmapx attention --session-file <file> --json`.

Select **System health** on Overview to focus the list of problems. The health count includes open warnings and critical issues. The bell badge counts those still awaiting acknowledgement. Informational notices appear separately.

**Acknowledge** mutes notifications and removes an item from the badge. An ongoing critical condition stays visible until a check confirms recovery. Find other acknowledged conditions under **Acknowledged**. Acknowledging an event such as a failed job dismisses that occurrence.

The API checks services, storage, jobs, integrations and certificates every minute. A service that stays unhealthy for three readings or restarts for two needs investigation. If disk space is low, inspect both free bytes and inodes on **System → Health**. Data, backups, state and Docker can share a filesystem. Run `openmapx backup list --json` on the host to [check backup expiry dates](./backup-and-restore.md#scheduled-backups) before deleting anything. Keep the keys, erasure journal and recovery state.

### Watchdog

A host timer runs `openmapx services recover-due` every minute. Set it up even if you disable automatic restarts. Each run publishes status to `infra/docker/state/host-status/current.json`. The watchdog can restart a running container after three consecutive unhealthy readings if it was previously healthy. It never starts a stopped container.

The watchdog excludes `api`, `traefik`, `data-manager`, `postgis`, `redis` and services outside the selection. It skips the run during an update, a restore or a backup, and leaves alone services reserved by other work and those that depend on them. It records each attempt in the database first and restarts nothing while it cannot.

The limit is three attempts per service per hour. While the service stays unhealthy, the watchdog keeps trying at most three times per hour. `service-watchdog-exhausted:<id>` stays open while three attempts fall within the last hour and means you need to fix the cause.

Only the host sets the policy. To suspend restarts during investigation, set `OPERATIONS_WATCHDOG=false` in `infra/docker/.env`. The next run reads the file. Health alerts continue. **Settings → Notifications → Restart unhealthy services** shows the value after you [apply the host settings](../install/configuration.md#settings-and-their-variables) with `openmapx services start api`.

#### Set up the watchdog timer

On Linux with systemd, save the following as `/etc/systemd/system/openmapx-watchdog.service`. Use the same user, instance directory and launcher path as for the [backup timer](./backup-and-restore.md#set-up-the-host-timer). Keep the two timers separate, because a backup can take hours.

```ini
[Unit]
Description=Restart unhealthy OpenMapX services within the watchdog's limits
After=docker.service

[Service]
Type=oneshot
User=openmapx
WorkingDirectory=/home/openmapx/openmapx
ExecStart=/usr/local/bin/openmapx services recover-due
```

Save the following as `/etc/systemd/system/openmapx-watchdog.timer`.

```ini
[Unit]
Description=Run the OpenMapX service watchdog every minute

[Timer]
OnCalendar=minutely

[Install]
WantedBy=timers.target
```

Enable the timer and check its next invocation.

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now openmapx-watchdog.timer
systemctl list-timers openmapx-watchdog.timer
```

If you use cron instead, add `* * * * * cd /home/openmapx/openmapx && /usr/local/bin/openmapx services recover-due` to the deployment account’s crontab.

For systemd logs, run `sudo journalctl -u openmapx-watchdog.service`. Each restart is logged with its service. The next run records an attempt that was interrupted as failed. If a service lease remains after an interruption, [check the interrupted operation](../install/upgrading.md#operations-whose-outcome-is-unknown) before the watchdog can act on that service again.

## Notifications

Open **Settings → Notifications**. Choose the lowest severity to send (`warning` by default, `critical` or `off`). Email goes to active administrators through the [configured mail provider](../install/configuration.md#email). An account without an email address, as after a sign-in with OpenStreetMap or Mapillary, gets none. A webhook is optional. Choose **Test saved alert channels** to check delivery. The test ignores unsaved edits and the severity threshold. It reaches the same administrators if email is enabled and also goes to the saved webhook if configured. Review host overrides if your changes have no effect.

OpenMapX waits five minutes before sending an alert. Resolved or acknowledged items, informational notices and old notifications recovered from backups stay silent. A channel sends a given problem at most once in 24 hours unless the severity rises. If the problem returns in that time and is still open at its end, another message follows then. There is no separate recovery message.

OpenMapX repeats a failed send for a day: five times in the first half hour, again half an hour later and then every hour. An alert therefore still arrives when the host had no connection or the mail server was down for some hours, unless the problem is over by then. An email that reached at least one administrator is not sent again.

After five failed attempts, or if one administrator could not be reached, the warning `notification-delivery-failing:<channel>` appears in the administration. The other channel sends it if it is on and the lowest severity is `warning`. Fix delivery and test again. A successful test clears the warning, and the next successful alert does too.

### Webhook

Use a trusted HTTPS receiver. The URL can reach a private address and may itself contain a secret. The receiver must respond to a `POST` with a 2xx status within ten seconds. Redirects fail. Deduplicate deliveries by `items[].id` across retries and ignore unfamiliar fields.

The JSON has `format: "openmapx-attention"`, `version: 1`, `batchId`, `sentAt`, a one-line `message` and an `items` array. Each item includes `id`, `key`, `severity`, `title`, `raisedAt` and an admin `url` if available. The payload omits the detailed error. For ntfy, a template can display just the summary.

```text
https://ntfy.example.org/openmapx?template=yes&title=OpenMapX&message=%7B%7B.message%7D%7D
```

## Collect a diagnostic report {/* #health-page-and-the-report */}

In **System → Health**, check free space and inodes. Choose **Create report** to collect application diagnostics. Review the sections and missing data before choosing **Download**.

From the host, use `openmapx system diagnostics --session-file <file>` with an [admin session](./admin-panel.md#host-cli-access) for the same report. For host checks and container logs, run the following command without session options. It also works when the API is down.

```bash
openmapx system diagnostics --offline
```

The offline report uses local Docker and file information. API-only sections appear as unavailable. Both commands write a private JSON file. Use `--out <file>` for a new path.

The report is limited to 2 MiB. An application report can include versions, storage, failed jobs, extension and backup status and recent API warnings. The offline report can include up to 200 lines per failing service. Look for truncation notes. Geocoder, Dawarich and local AI logs are excluded. **Read the file before sharing it.** Filters can miss names, locations or credentials in free text.

## Logs

### Service container logs

Find the service ID under **System → Services**. On the host, run `openmapx services logs <id> --tail 100`. Check the first error before a restart. Container logs have less personal data filtering than a diagnostic report. Keep them private.

### Container log rotation

By default, Docker's `local` driver keeps five files of up to 20 MB per container. An approved service-specific logging configuration can override this. A collector that tails Docker's `json-file` files cannot read `local` files. Use the Docker API or set `OPENMAPX_CONTAINER_LOGGING=daemon` and configure rotation in the Docker daemon. An unbounded log can fill the disk.

After changing the logging policy, recreate affected containers during a maintenance window. Use `openmapx services update <id>` for protected services. Recreating `postgis` interrupts the database. Check `openmapx check` for unbounded logs and confirm that the collector receives new entries. If the driver keeps no local copy, the CLI and offline report may have no logs.

### Application logs

Open **Activity → Application Logs**. Filter by minimum severity, source, time and text.

- **Since last restart, all levels** shows up to 10,000 recent entries by default. Pause auto-refresh to read earlier messages.
- **Stored warnings and errors** reads saved warnings, errors and fatal messages. Use **Refresh** for new entries. Try **All** if an older source is missing from the selector. A database outage can leave gaps.

Daily pruning uses `RETENTION_SERVER_LOG_DAYS` (30 by default). Open [privacy requests](./data-subject-requests.md) can retain entries longer. Container logs, reverse proxies and external collectors have separate policies.

### Purging historical application logs

Older entries can contain sensitive URLs. Before removing them, check legal holds, incident evidence and open privacy requests. Verify a protected [database backup](./backup-and-restore.md#test-the-database). A direct deletion bypasses automatic protections for retained rows.

In `psql` as `openmapx_api`, enter an approved UTC cutoff with an explicit time zone. Review the count and check for protected records before proceeding.

```sql
\prompt 'Approved UTC cutoff: ' cutoff
SELECT count(*) FROM app_log WHERE created_at < :'cutoff'::timestamptz;
```

Only if every matching row can be removed, run this in the same session.

```sql
BEGIN;
DELETE FROM app_log WHERE created_at < :'cutoff'::timestamptz;
```

Check the affected count. Use `ROLLBACK;` if it differs or you are unsure. `COMMIT;` makes the deletion permanent. Restrict any retained copies as tightly as the original logs.

### Audit log

Use **Activity → Audit Log** to find who changed a setting, account, sign-in client or service. Filter by action or target and compare the time with the job. API actions made through an administrator session can identify that administrator. The log can miss failed audit writes and direct host or database changes. It includes personal information such as IP addresses. The default retention is 365 days.

### Jobs

**Activity → Jobs** shows execution and logs. A cancellation request can remain `cancel_pending` until work stops. A disconnected browser leaves work running. Check the original job and [host operation status](../install/upgrading.md#operations-whose-outcome-is-unknown) before retrying. An applied configuration can still need data links or a service restart.

An integration reload can be cancelled only while queued. Reloading interrupts all running integration tasks. A **Scheduled task** has a result but no job log or cancellation control. Check its failure detail, such as a deadline or API restart.

Finished admin jobs default to 30 days of retention. Data Manager normally keeps completed jobs for 90 days. Pending cleanup or a privacy request can extend retention. Integration task runs expire 30 days after starting once finished.

## Provider health {/* #transit-provider-health */}

Open **Data → Transit → Pipeline → Provider health**. This table includes routing and geocoding integrations as well as transit providers. Check recent failures, the last error, response time and **Status**.

For directions and geocoding, a timeout, network outage or HTTP 5xx response starts a five-minute cooldown immediately. The next eligible request after that delay tests the provider. A failed trial extends the delay. A cached answer or a request served by an earlier provider leaves the trial available.

| Status      | What to do                                                                                                                      |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `healthy`   | For missing results check [regional coverage and timetable validity](./coverage-freshness.md).                                  |
| `degraded`  | Requests still reach the provider. Check credentials, endpoint errors and timeouts.                                             |
| `open`      | Requests skip this provider until the displayed retry time. Repeated failures extend the delay from five minutes up to an hour. |
| `half-open` | Try a real request. One trial can run. Reading the table leaves the trial available.                                            |

After fixing a credential or endpoint, **Reset** clears the failure window and delay. Verify a real query. Recovery takes three consecutive successes to return to healthy. Empty results, quota denials, policy restrictions and bad caller input do not open the circuit.

If the table is empty, check Valkey. Without it, provider calls may continue while quota-controlled refreshes stop. A provider with no recent observations may also be missing.

## Metrics

The API exposes Prometheus text at `GET /api/internal/metrics`. **Restrict this endpoint to your monitoring network.** It has no application session or token check and reveals provider topology and volumes. Verify an outside request returns HTTP 403 with the bundled proxy. For other proxies, [protect internal routes](../install/managing-services.md#behind-an-existing-reverse-proxy) before collecting metrics.

- Compare `transit_provider_calls_total` by provider, method and outcome with `transit_provider_call_duration_ms`. A skipped call may reflect coverage, capability or cooldown. Import the [Grafana dashboard](https://github.com/OpenMapX/openmapx/blob/main/infra/docker/dashboards/transit-providers.json) after configuring Prometheus.
- For directions, compare `routing_requests_total` and `routing_request_duration_ms`. `routing_route_count` and `routing_alternate_count` show how many results came back. Check `routing_baseline_available_total` before interpreting `routing_traffic_delay_seconds`. A negative delay means live travel time was shorter than the baseline.
- See [air quality metrics](./integrations-administration.md#air-quality-metrics) for source and freshness checks.

## Live road conditions in the routing graph

Data Manager can consume a `road-conditions-feed` such as [OpenConditions](../guides/openconditions.md). The live cycle runs every two minutes by default (`TRAFFIC_LIVE_CRON`). In `TRAFFIC_ROAD_CONDITIONS_MODE=shadow`, the default, it evaluates closures and speed caps without applying those changes to Valhalla. Live speeds are separate. Before considering `active`, check source permissions, attribution, capacity and recovery on an isolated deployment.

### Which speed measurements reached the graph?

Run `openmapx services logs data-manager --tail 100` and find `traffic-live: cycle complete`. If the [speed feed](../developer/service-manifest.md#road-conditions-feeds) supplies station numbers, look for `speedCoverage.bySource`. The same counts are in Data Manager's private `traffic/publication-evidence.json` under its data directory. Check `graph.lastPublishedAt`, `graph.lastAttemptOutcome` and `graph.expiresAt` before using a saved result.

Compare `received` with the source's routing count for the same `asOf` and access scope. Each station counts once per source. A missing report means the count is unknown. If `unattributedRows` is positive, some rows lack usable station evidence and the counts can be low.

- **Matched** means at least one directed edge matched. Check `unmatched` for missing ways, direction mismatches or links without a verified match. A station with different failures across its rows counts once under `multiple`.
- **Resolved** means the traffic archive contained a writable record for a matched edge. A drop here can indicate a missing tile or an outdated edge map.
- **Applied** counts stations whose speeds contributed to a committed edge, even if they covered only part of it. Closures, lower caps and later writes can replace a speed. A short measurement can also disappear when Valhalla cannot represent its length. Valhalla treats speeds below 2 km/h as unknown in this feed.

One station can account for several regular edges in `appliedEdges`. If several stations from the same source contribute to one edge, that edge counts once for the source. A graph write alone cannot tell you whether a particular trip used it. OpenMapX leaves route coverage unknown when a trace crosses a partly measured edge.

### Why a closure is not applied

Check `openmapx services logs data-manager --tail 100` for `traffic-live: conditions applied`. Compare the mode, written edges and applied conditions. A closure on the map can remain display-only.

| Field or message                         | What to check                                                                                                                                                                  |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `withheld`                               | An unavailable or expiring policy, stale feed or unverified graph can stop classification for the entire cycle. Check source expiry and graph status after a Valhalla restart. |
| `skipped`                                | Ambiguous road matches, unconfirmed reports and restrictions that do not apply to ordinary cars can be skipped.                                                                |
| `ineligibleReasons`                      | Check attribution, permitted uses, retention and whether the action has actually taken effect.                                                                                 |
| `incompleteSpans`                        | Check missing ways, graph age and tracing through `TRAFFIC_VALHALLA_URL`. An unresolved partial closure cannot safely close the whole road.                                    |
| `no shortcut index for the way→edge map` | Check access to Valhalla graph tiles and the next index refresh. A bypass through a shortcut edge can prevent confirmation of a written closure.                               |
| `Traffic writer still paused`            | [Inspect graph maintenance](#graph-maintenance-pauses).                                                                                                                        |

With closure avoidance on, check when the driver would reach the road. A tunnel that closes at 22:00 can affect a trip starting at 21:30. The router estimates each crossing from maneuver times and distance along the route. If the maneuver shapes don't line up, it uses the leg or route duration. Arrival deadlines work backwards. A wait or charging stop delays the next leg. Each detour gets a fresh check.

For a trip starting now, live traffic can already close an edge. A later reopening won't undo that live restriction. `planned_closure_on_route` means a conflict remains. Check the direction, access to the destination and whether a detour exists. For `planned_closures_unavailable`, check the feed's `scheduled_closures` list, the data age and route durations. If scheduled data is missing, the router still checks known closures and reports incomplete coverage. Each closure query covers up to 20 degrees in each direction. For wider trips leaving now, the router checks the departure area and reports partial coverage. Without a configured feed, a leg starting now needs no warning. Later legs, including those after a visit or charging stop, still report that planned closures could not be checked. Shadow mode records conflicts without rerouting.

### The applied set

On a trusted network, query Data Manager's `GET /traffic/conditions/applied` with the appropriate [bearer token](../install/configuration.md#data-manager-caller-tokens). Keep this route and token private. `writtenAt` is null before the first successful cycle. A missing traffic subsystem returns HTTP 501. Expired records have no current receipts or applied IDs.

Compare the write ID, graph generation, engine start, policy revision, expiry and receipts with the route's traffic evidence. A successful write or an entry in [Coverage & freshness](./coverage-freshness.md) alone cannot establish that a specific route used it. Missing or inconsistent evidence limits what can be claimed about closures and live-speed coverage.

Test with a known closure on an isolated graph. Compare the route geometry with and without closure avoidance. Check the open part of the same road, then test expiry, a feed outage and a router restart. A duration change alone cannot identify the cause.

### Graph maintenance pauses

Data Manager asks Valhalla to rebuild its traffic extract or apply predicted speeds through the shared graph directory, `infra/docker/data/valhalla/osm-pbf`. The watchdog stops the routing engine and pauses live writes until the rebuilt graph serves again. Refreshing only the way map keeps routing available. Allow space for the previous extract and a temporary copy of the raw way map. For predictions, allow room for clean loose tiles, the active tiles and a staged copy, plus a second tile archive and live extract. On Btrfs or reflink-enabled XFS with a compatible copy tool, the staged tiles initially share data blocks with the clean copy.

Activate a managed street graph before the first predicted speed bake. The watchdog checks for clean tiles before stopping the routing engine. If the logs report missing clean tiles, rebuild the street graph. Each bake starts from the clean tiles saved at activation. Keep the hidden files with their graph when restoring a backup. Only an empty array from the provider removes all predictions.

Check the Data Manager log for `incomplete trace pass` or `no rows matched`. Both leave the active graph in place. For unanswered requests, check Valhalla connectivity and the sample way IDs and HTTP statuses in the log. If Valhalla returns HTTP 400 with error code 444, it could not match the stretch. Compare the source geometry with the street graph. Other matched stretches can still supply predictions. Two workers share a time limit of two to fifteen minutes, depending on the number of stretches. They retry unanswered requests once within that limit.

Check `openmapx services logs valhalla` and `openmapx services logs data-manager`. Compare the `operationId` in `.traffic-request.json` and `.traffic-result.json`. A missing or older result means the watchdog has not reported an outcome. Wait for active maintenance to finish. If Valhalla is unavailable, Data Manager marks an expired request with `withdrawn: true`. A maintenance fence or an unfinished refresh of the way map still takes precedence. Check that Valhalla is running and reachable before retrying. If Valhalla stopped unexpectedly, its watchdog picks up the request on restart. If Data Manager restarted, the interrupted job can show as failed even when the watchdog completed the rebuild. Check for a matching result with `ok` set to `true`, no `.traffic-maintenance.json`, a healthy Valhalla and a successful test route.

If the matching result says `ok: false` and `.traffic-maintenance.json` remains, keep routing offline. Data Manager holds the Valhalla lease even after cancellation or restart. Check **Activity → Jobs**, the maintenance logs and `openmapx control status`. Confirm that the failed job owns the lease, no tool is running and no other operation needs recovery. Stop both containers on the host before changing files. Preserve the graph directory, including hidden files and any `.traffic-previous` directory, in a private location outside the data tree. Fix the cause, such as a full disk or damaged graph.

- **Retry the same rebuild.** Move only `.traffic-result.json` out of the directory. Leave the request, fence, previous files and prepared inputs intact. The watchdog resumes from the fence even if the request was withdrawn during admission.
- **Abandon the rebuild.** Only proceed if you can restore a verified, consistent graph, extract, raw way map and generation manifest together. Restore that set with both containers stopped. Keep the failed request and its matching failure result in place. Move the fence into the private recovery copy only after verifying the restored set. Never remove the fence to serve a partial graph.

Restart Valhalla and Data Manager. A successful retry clears the fence and records success. After abandonment, Data Manager reads the original failure. In both cases check that `openmapx control status` no longer shows the job holding Valhalla, then verify health and a test route. Do not clear the lease manually.

If the log says `Traffic supervisor fenced the worker`, inspect and repair the traffic journal and graph. Preserve and remove `.traffic-disable.json` only after repair, then explicitly restart both services. Moving a maintenance file cannot repair a damaged journal.
