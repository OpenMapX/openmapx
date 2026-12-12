---
title: Upgrading
description: Check and apply an application release, verify it, and recover or roll back an update.
sidebar_position: 6
---

# Upgrading

An update replaces the selected container images with those of a newer
release. The instance directory needs no new source: the `openmapx` launcher
runs the CLI of the release the instance runs, and the release's own update
helper renders its configuration. The update migrates the database from the
new API image. Plan a maintenance window and preserve recovery state before
replacing services.

The commands below use the host's `openmapx` launcher and run in the instance
directory (see [Getting started](./getting-started.md)). In a development
checkout, run the same commands as `pnpm openmapx`.

Refresh source datasets and indexes separately, following
[Preparing data](./preparing-data.md).

:::tip[Backup recommended]
A pre-update backup is optional, but recommended when the deployment contains
state you cannot readily recover. The admin panel's update confirmation leaves
this choice with the operator and enables it by default.
:::

## How an OpenMapX upgrade works

Application images are prebuilt and selected through a release manifest. The
instance directory holds the configuration and state; the CLI, the service
definitions and the files the services mount come from the release images. An
upgrade has three steps:

1. [Check](#1-check-the-release) the candidate release.
2. [Apply](#2-apply-the-release) it through **Admin → System → Updates** or
   `openmapx update apply`. The update takes the pre-update backup first; keep
   that option enabled.
3. [Verify](#3-verify-the-upgrade) the result.

Each configuration generation names the ops-agent image of its release in its
`cli-image` file, and the launcher runs the CLI of the image the current
generation names. Applying, reverting or rolling back an update therefore
changes the host CLI with it.

Application release metadata selects five digest-pinned images: the API, web,
data-manager, ops-agent and Transitous runner. Some digests can be reused from an earlier release. Do not infer
the selected release from one image's source revision or a mutable tag. See
[Product releases](../developer/product-releases.md) for publication and security
scan behavior.

For a reproducible rollback reference, use the run-qualified manifest tag
`ghcr.io/openmapx/release-manifest:<commit>-<run-id>-<attempt>` (the identifier is
also stored in its JSON `release` field), or a manifest digest. Bare commit-SHA
aliases can move when a security refresh rebuilds the same source commit.

The release manifest acts as a **release lockfile**. Atomic release selection
means an update chooses one complete set of image digests. Container replacements
still happen in steps; it does not promise a simultaneous switch or automatic
rollback of database changes. The docs website has its own publication channel
and is not part of this application update.

Some releases change how the operations agent and Data Manager store their
records of host operations and do not convert earlier records; their release
notes mark the change as breaking. Such a release needs a fresh installation
with an empty API database and an empty `infra/docker/state`: do not upgrade an
existing installation to it in place, and do not delete individual state files
to make it start. Such a release carries a new state epoch in its release
manifest: `compose release --check`, System → Updates and `update apply` refuse
it on an installation of another epoch and say that it cannot be applied in
place.

## Backups before an upgrade

Applying an update takes a named pre-update backup first, unless you decline
it; `update revert` restores that backup. **The pre-update backup holds only
the PostgreSQL database**, and a revert restores only the database: the
volumes of other services, such as Dawarich's location history and
attachments, keep what they held when the update stopped. When you need to be
able to return those as well, take a full backup of your own before you start.
The backup command captures every declared backup target under
`infra/docker/backups/`: PostgreSQL as a compressed logical dump and other
included volumes as tar archives.

```bash
openmapx backup create --name pre-upgrade
```

Heavy region-derived index volumes (Nominatim, Pelias/Elasticsearch, Valhalla,
MOTIS, Photon, TileServer, Overpass, regol-server) are excluded from ordinary volume backups.
Rebuilding them can take substantial time; keep an independent artifact strategy
if recovery time requires it. Backups also include declared managed Dawarich state when selected; its
location history and attachments require special care. Do not assume every
bind-mounted file or generated secret is captured.

Preserve deployment configuration, generated secret files, and required recovery
state separately under a protected operator backup policy. A copy of `.env` alone
is not sufficient for recovery; keep encryption keys and the erasure journal
needed by restore. For a local
configuration safety copy:

```bash
cp -p infra/docker/.env infra/docker/.env.bak
chmod 600 infra/docker/.env.bak
```

A restore overwrites data and has schema and erasure-journal checks: it refuses
a database newer than the running release knows. Inspect
the snapshot and follow [Backup and restore](../administration/backup-and-restore.md)
before restoring. When appropriate, stop clients through the restore workflow:

```bash
openmapx backup list                      # show available snapshots
openmapx backup restore pre-upgrade --stop-running
```

See [Backup & restore](../administration/backup-and-restore.md) for per-service
restore, the schema check, and `--stop-running`.

:::note[Read the release notes]
Before upgrading, read the release notes for breaking changes, including
a renamed environment variable, a new required secret, or a manifest change that
needs attention. OpenMapX is under active development, so an occasional manual
step between versions is expected.
:::

## 1. Check the release

In the instance directory, as the deployment/store owner, check the configured
candidate without changing selected or running images:

```bash
openmapx compose release --status
openmapx compose release --check
```

The check pulls only the small metadata image, validates the five immutable
image pins, and caches the canonical manifest under its digest. It prints a
**Checked release** ID and a **Manifest digest**. It does not change the applied
configuration's pins, download application images or replace containers. Configuration changes
require inspection before checking again.

With a running API, `openmapx update check --session-file <file>` runs the
admin panel's check instead and prints the same ID and digest, with the
`update apply` command for them. It takes the administrator session file that
step 2 describes.

### Update check

The API also checks by itself once a day: the operations agent pulls one small
manifest image of the configured channel from the configured release registry
(`OPENMAPX_RELEASE_MANIFEST_REPOSITORY`, `ghcr.io/openmapx/release-manifest` by
default) and caches it. That is the only outbound request the check makes; it
downloads no application images and changes nothing that runs.

The API looks every five minutes whether a check is due. One is due 30 seconds
to 10.5 minutes after the API starts when the last attempt is unknown or more
than a day older than that start; otherwise a day after the last attempt plus up
to an hour. While a host-changing or backup job is active, the check waits for
the next look, five minutes later. A restart does not add requests: the time of
the last attempt, and a request still in flight, are kept in the database.

The check is not an admin job and does not appear in Activity.
**Admin → System → Updates** shows when the release was last checked, how that
check ended, its last success and last failure, and when the next scheduled check
is due. A scheduled check that fails is recorded with its error, and after seven
days without a successful check the instance raises an attention item. **Check now** there, or `openmapx update check`, still runs
a check job at any time.

To make no scheduled request, set the setting `updates.automaticCheck` to
`false` through the admin settings API (`PATCH /api/admin/settings`), or set
`UPDATES_AUTOMATIC_CHECK=false` in `infra/docker/.env` and apply the
configuration; the environment wins over the stored setting. The settings pages
of the administration do not show this setting yet.

## 2. Apply the release

For an existing installation, use **Admin → System → Updates**. Check the
configured release and apply that exact candidate. The page names the running
release's version, or the build of a `main` release, and when it was created.
It names the candidate's
relation to the running release, its impacts ("Breaking", "Database migration",
"Security", "Action required"), whether it migrates the database, and links to
the release notes of every release in between (for a `main` build, to the
changes since the running build). It also counts the services that differ from
their configuration, with **Apply** to recreate them, and says when `.env`
changed since the last apply.
The coordinated producer preserves Data Manager ownership, drains active work,
records the update as one maintenance in the operations agent's state and
observes the original job across API and agent replacement. Keep the backup option enabled.

The host CLI's `update apply` can drive the same update job when only the panel
is unavailable. Run `update apply` as the examples below show: from the private
directory that holds the session file and receipt, with `OPENMAPX_ROOT_DIR`
naming the instance directory, and with the ID and digest the check in step 1
printed. If an agent/helper
replacement or prerequisite actually failed, inspect Activity and System →
Health and resolve it first. Running the same candidate through the CLI
does not repair that failure and may create another backup.

While an update runs, the page lists its steps and their state; afterwards it
shows the outcome. An update that stopped part way stays open: the page then
shows only its outcome, **Finish update** and **Return to** the previous release.
Finishing asks you to confirm, because it migrates the database if needed,
replaces the affected services and interrupts running data jobs. The return
names the pre-update backup and its time, warns when `.env` differs from what
the previous release's configuration recorded, or says that it could not be
compared, and asks you to type `REVERT OPENMAPX`. When the page says the update state
cannot be read, or the API does not answer, continue on the host as
[When an update did not complete](#when-an-update-did-not-complete) describes.

As the account that runs the stack (the owner of `infra/docker/state`), create
a private directory for the client receipt and an operator-provided session
file:

```bash
mkdir -p "$HOME/.local/state/openmapx"
chmod 700 "$HOME/.local/state/openmapx"
```

The launcher mounts only the instance directory and the working directory, so
run `update apply` from that directory and name the instance with
`OPENMAPX_ROOT_DIR`, as the examples below do; a path outside both is refused.

The session file must already contain only the signed-in full administrator's
Better Auth session cookie (`better-auth.session_token=…` or its `__Secure-`
variant), be owned by this user, have mode `0600`, and have one link. Obtain it
through your normal administrator session; the CLI never discovers browser
credentials or creates a session.
Do not commit or publish it. The session needs at least two minutes remaining;
if it later expires, provide a fresh session for the same administrator and resume.

Replace the checked ID and digest below. The receipt path must be new:

```bash
cd "$HOME/.local/state/openmapx"
OPENMAPX_ROOT_DIR=/srv/openmapx openmapx update apply \
  --release-id CHECKED_ID --digest MANIFEST_SHA256 \
  --session-file admin-session --receipt update.json
```

The default API origin is `https://DOMAIN`; `--api-origin https://maps.example.org`
sets it explicitly. Credentials are sent only to that exact HTTPS origin, with
redirects refused. `--allow-loopback-http` is only for explicit local development.

The command checks for other maintenance work, then sends the checked release
to the admin panel's update job through the real administrator's public API and
observes that job. The job downloads the release's images, takes the named
pre-update backup and applies the release, exactly as the admin panel does; the
command takes no backup of its own. The server's writer and coordinator checks
remain authoritative. A refused or incomplete outcome is never reported as a
successful update.

The release's images are downloaded before the instance enters maintenance,
and images already on the host with the pinned digest are not downloaded again.
If the registry is unreachable or an image cannot be verified, the update fails
at this point: every service keeps running the old release and no maintenance
state is held. Once maintenance begins, the update only checks the frozen
release and the pinned images already on the host and never contacts the
registry.

An update is refused before it starts when the host lacks room for it, with
the filesystems and amounts named:

- the free space of the `docker`, `data` or `state` filesystem cannot be read;
- one of them is critically full: less than 3% of its size free, or 10 GiB
  when that is less, or less than 3% of its inodes free;
- the `docker` filesystem has less free space than twice the size of the
  images the running release's selected services run (`api`, `web`,
  `data-manager`, `ops-agent`, and `transitous-runner` when transit is
  selected). An image that is no longer on the host is not counted. When
  Docker answers for none of them, the update is refused with "try again".

Free space (for example with `docker image prune` after an earlier upgrade, see
[Reclaiming disk after an upgrade](#reclaiming-disk-after-an-upgrade)), then
apply the update again. When the operations agent does not measure the
`docker` filesystem, the image-size rule is skipped and the update's log says
so.

To skip the backup, add `--no-backup`, matching the admin panel's backup choice.
The receipt retains this choice; use the same flag when resuming that update.
An update without a backup cannot be reverted with `update revert`.

The request's key and body are retained before sending. After a transport error,
API restart or observation timeout, resume the original receipt:

```bash
cd "$HOME/.local/state/openmapx"
OPENMAPX_ROOT_DIR=/srv/openmapx openmapx update apply \
  --release-id CHECKED_ID --digest MANIFEST_SHA256 \
  --session-file admin-session --receipt update.json --resume
```

An accepted job is observed by its original ID; unknown POST outcomes replay only
the original key and body. The API answers that replay with the job the first
request started, even when that job already ended, and refuses the key with
another body, so a lost response never starts a second update. The job itself survives an API restart: the restarted
API runs its steps again under the same operation keys, so a step that already
reached the operations agent returns its original operation. A definite refusal stops.
A receipt written by `system update` of an earlier release cannot be resumed;
inspect Activity and start again with a new receipt.
Activity shows `system.update` for this workflow. After completion, verify the
actual running image digests and health; selected pins alone do not prove a
running deployment. The session file is preserved so you can decide when to
remove it.

### Bootstrap and recovery selection

Bare `openmapx compose release` renders a configuration generation without
recreating containers. When the applied configuration already pins a release,
you can reselect only the same canonical manifest digest. This applies even
when Data Manager is absent or two releases share its image. To change
releases, use `openmapx update apply` or `openmapx control rollback`.

After clearing pins, bare selection and automatic startup require the exact
manifest that was current when you cleared them. After a revert, failed update
restore or control rollback, reselect the restored release even if a newer
generation remains on disk. Further renders preserve this requirement.
Older configurations without this record fall back to the newest retained pin.
A clean installation can select its first release.
For recovery with an existing Data Manager, select the exact release it ran.
The container's recorded image reference and actual image identity must both
match the selected Data Manager image. An ambiguous or unavailable Docker
observation stops selection.

Do not select a new pin and then run `services update data-manager`. Host service
lifecycle commands keep the applied pins; a Data Manager update needs
the coordinated producer above. Updating other services individually does not
complete an application release and API migrations move forward only.

For bootstrap, the CLI validates all five image pins before selecting. `stable`,
the default, is the latest promoted stable release; `preview` follows named
prereleases; `main` is the development pointer, and an instance that tracks it sets
`OPENMAPX_RELEASE=main` in `infra/docker/.env`. Exact versions or metadata image digests pin a particular
selection. A missing stable release, preview or pin fails without falling back to a
faster channel. See [Product releases](../developer/product-releases.md).

An unfinished update or unconsumed handoff must finish or recover before a new
update. Preserve those records and inspect Activity and System → Health; do not
reinterpret pinned images in the applied configuration as proof of completion.

### Recovering a refused host service update

A standalone host `services start` or `services update` that fails releases its
service locks as it exits, once its failure is recorded under
`infra/docker/state/ops-agent/lifecycle/<operation-key>.json`, so you can fix the
cause and run the command again. Containers that already started are left running;
the retry converges on them. The locks stay in place when the failure could not be
recorded, or when a hardlink request had already been issued to Data Manager. A
later command that finds a service locked names the operation holding it.

A read-only traffic inspection failure is terminal. When Data Manager restarts
during a traffic, catalog proposal, dataset reload or ambient publication job, the
new process settles that job by observation, at startup and then every 10 seconds.
It looks up each host operation the job attempted by its operation key, asks the
agent to cancel one that is still running, and never resubmits one. Once every
attempted operation has finished, or none was attempted, the job ends as
`interrupted` and stops blocking later data jobs. While an operation is still
running, or the ops-agent cannot answer for it, for example while the agent is
down, the job keeps data work fenced. When the agent restarted mid-operation it
reports the operation as failed with a recovery-required outcome, which does not
prove the host effect ended, so the job waits until the operation's deadline plus
30 seconds has passed.

### Operations whose outcome is unknown

Every command that changes containers (stop, restart, start, recreate, update,
remove, `compose down`, backup restore) first claims its services in
the operations agent's lease store. A backup create claims each service it stops
on its own, one at a time, and waits up to ten minutes for one another operation
holds. The host's `compose up` and `services start`
claim nothing, as before, so that they still work while a data job runs; while
an update runs or is open they are refused, like every host command that
changes the configuration (see
[When an update did not complete](#when-an-update-did-not-complete)). While one holds a service,
another waits up to five seconds for it and then refuses with a message that
names the holder's operation key and points to `openmapx control status`. A
failure Docker reports with an exit code releases the services; a crash, timeout,
killed command or lost connection to the Docker daemon leaves the outcome
unknown, and the services stay held until you resolve it. On the host:

```bash
openmapx control status                                  # held leases, unfinished operations, lock holders
openmapx control resolve --op OPERATION_KEY --as failed  # or --as committed
openmapx control clear --op OPERATION_KEY                # drop a lease whose holder is gone
openmapx control clear --lock writer                     # a lock whose holder cannot be proved gone
```

Check the containers first: each command prints what Docker reports for the held
services before it changes anything. Resolve as `committed` when the effect
completed and as `failed` when it did not. Resolving a configuration maintenance
also settles Data Manager's configuration fence, which otherwise keeps refusing
data jobs; clearing one leaves that fence prepared until you resolve it. Every
clear and resolve is appended to `infra/docker/state/ops-agent/control-audit.jsonl`.
A lock is reclaimed automatically when its holder is provably gone; on macOS, and
for a host CLI holder seen from a container, `control clear --lock` is the way out
once you have checked that the holder has exited.

Rendering stops, with the reason, when `infra/docker/.env` is not the deployment
user's own regular file, has more than one link, or its group or others can write
it: run `chown "$(id -u)" infra/docker/.env && chmod 600 infra/docker/.env`.

The retained configuration helper replaces the selected application services
without restarting unrelated dependencies. A failure can require reconciliation;
inspect the original Activity job and preserve its recovery records. Do not infer
a rollback from a disconnected API or an unchanged release-status field.
System status lists the five services whose images the release pins: `api`,
`web`, `data-manager`, `ops-agent` and `transitous-runner`.

The applied configuration generation holds the release's image pins, so
restarting or re-rendering the stack keeps the digest-pinned release. The checkout-free launcher requires pins and refuses to clear them. Before the first render, run `openmapx compose release`.
If the launcher reports an image mismatch on a pinned installation, repeat the
render or start without `--release`. The current generation selects its own CLI
even when the channel has advanced or the manifest cache is empty.
Forks and mirrored registries select their own channel with
`OPENMAPX_RELEASE` and `OPENMAPX_RELEASE_MANIFEST_REPOSITORY` (see [Configuration](./configuration.md)).
`services update` keeps the applied release pins and stops before container
recreation if pulling that pinned release fails. Use System → Updates or the authenticated `update apply` workflow
when deliberately applying a newer release.

From a source checkout, explicit `OPENMAPX_RELEASE=local` disables automatic
release resolution. It does not remove the pins of the applied configuration.
Clear them explicitly:

```bash
pnpm openmapx compose release --clear
```

This renders the applied configuration again as a new generation without pins;
running containers keep their images until they are next recreated. It refuses
while the running Data Manager uses the pinned image, and on ambiguous or failed
Docker observations. `--clear` cannot be combined with `--status` or `--check`.

Clearing does not change your environment. If automatic resolution remains
enabled, the next `compose up` pins a release again. To use local images,
separately set `OPENMAPX_RELEASE=local` in `infra/docker/.env`. With no
pins and resolution disabled, service updates pull the manifest tags and may
continue after pull failures to allow local images. This is not an offline mode;
Compose can still pull application images. `compose up` and `compose pull` pin
the release the configured selection resolves to when the applied configuration
pins none and product services are included; they keep existing pins. Exact
helper pull failures never build a replacement image.

Each configuration generation records the local image its services' tags named
when it was applied. `compose up` pulls the images the host lacks before it writes
its generation, so the first `compose up` of an installation using tags records
its images too. A pulled tag therefore leaves
running containers in place and under the operations agent's control until they
are recreated: a Data Manager update cancelled after its image downloaded blocks
no later configuration change.

To reconcile the **entire** enabled stack while retaining the selected app
release, use the CLI:

```bash
openmapx compose pull
openmapx compose up
```

`compose up` renders a new generation that keeps the applied release pins. Heavy
backend engines that did not change are left running untouched.

:::note[Pull vs. build]
There is no "rebuild the app" step in a normal upgrade. The application images are
pulled by immutable digest from GHCR through the aggregate release manifest. You
only build images yourself if you're doing local development against the source,
which is outside the self-hosting flow.
:::

:::caution[Stricter `DATA_MANAGER_URL` validation]
`api` now refuses a `DATA_MANAGER_URL` that is plain `http://` on any host
other than `localhost`, `127.0.0.1`, `::1` or the data-manager's
project-unique name `openmapx-data-manager`, and rejects URLs with credentials, a path prefix or a query
string. If you reach the data-manager over HTTP on a LAN address or a custom
service name, list that hostname in `DATA_MANAGER_PLAINTEXT_HOSTS` (see
[Configuration](./configuration.md)); a path prefix must be moved to a
dedicated hostname or port.
:::

### An application update that never applied

A prepared update that never starts applying ends on its own: once its
preparation deadline passes, the operations agent settles Data Manager's
configuration fence as unused and releases the update's services. Cancelling the
**original** job in Activity before any step started does the same at once. The
previous application containers keep running, and the job finishes without
replacing containers or making a backup.

An update whose fence preparation got no answer from Data Manager stays at
preparation with `recovery_required`. Check `openmapx control status`, then
resolve the original operation with `openmapx control resolve`, as described
under [Operations whose outcome is unknown](#operations-whose-outcome-is-unknown).

Start a fresh checked update afterward; use `--no-backup` for CLI updates and
their resumes when that is your selected policy, or disable the panel's backup
option. Do not delete locks, clear database flags or edit the agent's records.

### Database migrations apply automatically

OpenMapX does not have a separate "run migrations" command for a self-host
upgrade. When the update replaces `api`, it first stops the
old `api` and applies the new image's pending Drizzle migrations in a one-off
container. Their output is part of the update's output. Only then does it start
the new containers. The migrator is **idempotent**; it skips migrations that are
already applied and only runs the new ones.

`api` also applies pending migrations whenever it starts, so a container
started any other way catches up too. After the update's migration step there
are none left. You can confirm it ran cleanly in the API logs:

```bash
openmapx services logs api --tail 100
```

A successful upgrade logs `Database migrations applied`. If a migration fails,
the error is logged there. The update then ends without replacing the API; see
[When an update did not complete](#when-an-update-did-not-complete).

:::caution[Migrations move forward only]
Drizzle migrations are forward-only. There is no automatic down-migration. Once a
new `api` has migrated the database, `openmapx control rollback` refuses to
return to the older release (see [Rolling back](#rolling-back)); restore the
matching database backup instead. Keep the update's pre-update backup enabled
for upgrades that cross a schema change.
:::

#### While a migration runs

The migration step logs `Applying N database migrations` with their names before
it starts. The API is unavailable until it finishes and the new containers have
started. A migration that changes many rows can take a while. To follow it:

- Every minute, it logs `Still applying database migrations` with the statement
  it is running and for how long. If that statement is waiting for a lock another
  database session holds, it logs that instead.
- In PostgreSQL the migration's session is named `openmapx-api-migrations`.
  From `psql` in the `postgis` container, connected to the `openmapx` database:

  ```sql
  SELECT state, wait_event_type, now() - query_start AS running, left(query, 80)
  FROM pg_stat_activity WHERE application_name = 'openmapx-api-migrations';
  ```

Let a migration that is making progress finish. All pending migrations run in
one transaction, so stopping the update rolls every one of them back. The
previous `api` then starts again, nothing is replaced, and the next update
repeats the migrations from the beginning. A migration that fails does the same.

A long migration needs no other path: the update's release helper runs it,
whether the update was applied from the admin panel or with `update apply`.
The helper has 24 hours from its start, and its forward work (the migration,
replacing the services and the soak after it) must end two hours before that,
22 hours after the helper started; the job around it is allowed 48 hours,
backup and image download included. Meanwhile:

- **Admin → System → Updates** shows the step _migrating_ as running while the
  API answers; once the old `api` is stopped, open tabs show the maintenance
  page "Updating to …; back shortly".
- `openmapx update status` on the host shows the phase `migrating`, and the
  migration logs `Still applying database migrations` every minute, as above.

A migration still running at the forward deadline is stopped like a failed
one: its transaction rolls back, the previous `api` starts again, and the
update ends contained with the database unchanged. Apply the release again
once the cause is known. Do not apply a release with `openmapx services
update` to get around an update: it takes no pre-update backup and records no
update to finish or revert.

### PostgreSQL major versions

From PostgreSQL 18 on, the database images keep their cluster in a directory
named after the major version, below the volume's mount. An image of another
major on the same volume would start a new, empty cluster beside yours. An
update therefore checks every service whose new image sets `PG_MAJOR`: it reads
the `PG_VERSION` files in the service's volumes with a short-lived, read-only
container of that image, without network. When a volume holds a cluster and
none of the new image's major, the service is **held**: it keeps the image it
runs now, through this and every later update, while the rest of the update
goes on. **Admin → System → Updates** then says "&lt;service&gt; stays on
&lt;image&gt;: its volume holds PostgreSQL &lt;found&gt;, and the new image
needs PostgreSQL &lt;major&gt;." A fresh, empty volume is never held.

Host renders and admin configuration changes check the
engine version and keep the same holds. If the check cannot determine whether a change is safe,
the host refuses to commit the new generation. When you re-enable a database,
OpenMapX checks its retained volumes too. The host and agent pull a missing candidate
image before checking it. The agent logs the pull while other configuration
writes wait for it to finish. After a subset render or a disable, OpenMapX can
reuse the newest retained image it can verify locally against the cluster.
If the refusal names an unreadable retained image, pull it and apply again
to check its major. If the volumes contain only another major and no compatible image can be
verified, back up and migrate the cluster before enabling the service. Missing and empty volumes remain eligible.

A held service is released at the first update or **Apply** after its volume
holds a cluster of the new major. OpenMapX does not move a cluster between
majors itself: take a full backup, then upgrade the cluster by hand (a dump of
the old cluster restored into one of the new major, or `pg_upgrade`, following
the PostgreSQL documentation) before you apply again.

The update fails, with "could not inspect the database volume of
&lt;service&gt;: &lt;reason&gt;", when the check cannot read a volume: for
example when the new image lacks the `timeout`, `find` or `head` command the
check runs, the check's container fails, or a `PG_VERSION` marker is empty or
unreadable. Check the named volume and image before retrying.

## 3. Verify the upgrade

Check that every container came back healthy and the API is serving:

```bash
openmapx services status                  # container + health state for all services
curl --fail --silent --show-error https://maps.example.com/api/status
```

Replace `maps.example.com` with the actual domain. The CLI loads `.env` only into
its own process, so `${DOMAIN}` is not automatically available in your shell.
When pins exist, `compose release --status` shows them alongside the selection
used by `--check`, including a selector saved in the applied platform settings.
`services status` reports
container/health state; neither alone proves matching running digests. Inspect
the running image identity when verifying an exact release.

Then load the app in a browser and exercise the core paths; search, directions,
and any self-hosted engines you run. If a service is stuck, tail its logs:

```bash
openmapx services logs <id> --follow
```

For per-engine checks after an upgrade, see the verification steps in the
relevant guides; [routing engines](../guides/routing-engines.md),
[geocoders](../guides/geocoders.md), [transit engines](../guides/transit-engines.md),
and [OSM data queries](../guides/osm-data-queries.md).

## When an update did not complete

An update that stopped part way stays open until it is finished or reverted,
and no other update, configuration change or converge starts meanwhile. While
the API runs, **Admin → System → Updates** shows the outcome with **Finish
update** and **Return to** the previous release. When the API does not answer,
the web app shows a maintenance page instead: "Updating to … ; back shortly"
while the update runs, and "The update to … did not complete. An administrator
must run `openmapx update status` on the host." once it has stopped.
If publication stops between the attempt record and the public status file,
the agent republishes the latest outcome, including a host finish or revert.
It leaves the host lease for the host CLI to settle.

If the helper stops during launch, verification or the engine volume check,
the update can end as contained before the committing render. Once Docker
is available, run `openmapx update status`. For an open attempt,
`openmapx update finish` checks the original pointer, service and generation
history, and any recorded database fingerprint before confirming that no
changes took effect. A saved candidate directory alone does not mean the
pointer switched. Finish checks its release manifest against the update.
If the database cannot be read, restore access and retry
finish. After containment, fix the cause and start a fresh update. If the
update changes while a host command waits for confirmation or pulls images,
check status again before retrying.

If the recovery helper cannot start, the update stays open and both
configuration generations remain protected. Retry recovery after correcting
the launch failure. A retry of a revert that recorded a completed database
restore resumes without restoring the database again. A resumed revert checks
for stopped services and repeats the health watch for services it started.
Automatic recovery, finish and revert republish the target service selection
and routes even if the pointer already moved. Once the revert has
advanced past `reverting`, both the host and the admin panel refuse to finish
the update. Continue the revert in **Admin → System → Updates** or run
`openmapx update revert` on the host.
During `revert-engines` and `revert-restore`, expiry pruning keeps the
pre-update backup. A retry can use it after expiry if it is still readable,
matches the original release and generation, and the erasure journal still
covers it. After the restore is recorded, normal expiry pruning resumes.

On the host, these commands need no API:

```bash
openmapx update status        # the open update, its outcome, and the ways on
openmapx update finish        # finish it with the new release's code
openmapx update revert        # return to the previous release and its backup
```

`update status` names the releases, the outcome and the phase the update
reached, the service that failed with the helper's message, the backup a revert
returns to with its time, and the operations of others that still hold
services. `update finish` makes the new release's configuration current,
migrates the database when it is behind, and replaces the services it still
has to replace. `update revert` makes the configuration the update started
from current, restores the database from the pre-update backup, and recreates
the services; it asks first, naming the backup's time and any change to
`.env` since that configuration, unless you pass `--yes`. Everything written to
the database after the backup is lost, and every user is signed out, because
backups hold no sessions. An update applied without a backup
cannot be reverted. The admin API refuses the revert before queuing it.
Run `openmapx update finish` to recover that update. See the [CLI reference](../developer/cli-reference.md#update)
for how both commands wait for other work on the update and take over one that
was killed. When the operations agent is not running, for example after a
reboot, both start it first, so that it releases what it holds for the update.

While an update runs or is open, the host refuses every other command that
changes the configuration or what an update returns to, before it changes
anything, with a message that names the update and these three commands:
`compose render`, `compose up`, `compose pull`, `compose release` (except
`--status` and `--check`), `control rollback`, `services enable`, `disable`,
`start`, `update`, `build` and `build-all`, `integrations install` and
`remove`, `data import`, `update` and `link`, and `backup restore`, `delete`
and `prune`. It refuses them as well when the update records cannot be read.
Stopping and restarting services, `compose down`, `backup create`, the
`control` commands other than `rollback`, and every command that only reads
stay available.

An unattended instance gets no attention item while its API is down, so the
only alarm then is an external uptime check: point your monitoring at
`https://DOMAIN/api/status` (see [Monitoring](../administration/monitoring.md)).
Once an API runs again, the instance raises its update attention items.

## Rolling back

`openmapx control rollback` returns to the configuration that was applied with
the previous release, and to that release, after an update that completed:

```bash
openmapx control rollback        # print the plan; nothing changes
openmapx control rollback --yes  # roll back
```

The target is the newest retained configuration generation that pins an older
release than the applied one; renders and configuration saves made since the
update do not move it. A generation of a newer release, such as the one a
revert leaves behind, is never the target, so a rollback never goes forward.
Generations left without pins by clearing the release pin are skipped, and the
command refuses while the applied generation pins no release. It also refuses
when no such generation is retained: no release update was applied, or its
generation was pruned (sixteen generations are kept).

A rollback renders nothing and needs no checkout. With `--yes` it first pulls
every image of the target generation that the host lacks, and stops with the
image named, before changing anything, when a pull fails. Under the rollback
lease it checks the target engine images against existing volumes. Before
moving the pointer it checks again for an open update and reads the live
database migration state again. If an update is open, run
`openmapx update status` and finish or revert it before retrying rollback.
A newer PostgreSQL cluster blocks rollback even if an older cluster remains
alongside it. Restore a compatible backup or
fix forward. Rollback never substitutes a different engine image.

After the checks pass, rollback makes the target generation current again, which restores its service selection (so services the
newer release retired come back) and the Traefik routes it was applied with,
and leaves your override files as they are. A generation applied before its
routes were kept leaves the routes as they are, and the command says so. Next it
applies that generation's data links and recreates, from the generation's own
Compose file and with the images already on the host, every service whose
container differs from it or has none, including one whose difference cannot be
read: the operations agent first, then Traefik, the API, the web app, Redis,
PostGIS, and every other service last. When one fails, it still recreates the
rest, and keeps every service claimed: check the containers, settle the
rollback with the `control resolve` command it prints, then run
`openmapx compose up` to start what did not start. Do not run rollback again,
which would look for a release older than the one now current.

If publication fails after the pointer moves, the services stay held.
Fix the filesystem problem and restore the service selection from
`infra/docker/state/ops-agent/configuration/current/service-selection.json`
to `infra/docker/state/ops-agent/service-selection.json` as the deployment user
unless an environment override controls selection. Resolve the held operation
as instructed and run `openmapx compose up` to regenerate the routes and start
the services. Do not repeat rollback.

**Rolling back reverts every configuration change made since that
configuration was applied:** the release selection, the selected services,
service configuration and secrets all return to its values. Re-apply any change
you still want afterwards. Services that configuration does not select keep
running; stop them with `openmapx services stop <id>`. A rollback does not
restore `infra/docker/.env`: when it changed since that configuration was
applied, the command says so and lists the variable names added and removed
since, and the services start with today's `.env`.

The command refuses when the database has a newer migration than the previous
release ships. The migrator only applies migrations newer than the newest applied
one, so an older API would otherwise run against a newer schema without complaint.
CI records each release's newest migration in its release manifest. PostGIS must
be running so that the command can read the database's migrations.

To go back to a release older than the database allows, restore a backup taken
on that release ([Backup and restore](../administration/backup-and-restore.md)),
then run `openmapx control rollback`. An update never moves the instance to an
older release.

## How long renamed names keep working

A renamed or removed environment variable, setting key, service configuration
key of a built-in service, host CLI command or flag, admin API route or request
field keeps working, mapped to its replacement, for at least two named minor
releases and six months after the release that deprecates it, whichever is
longer. This matches the promise for the extension SDK's exports
([Extension compatibility](../developer/extension-compatibility.md#deprecation-promise)).

After the deprecation period, a release may stop declaring a configuration key.
On upgrade or rollback, the running release ignores stored service and
integration settings and vault keys absent from its schemas. It also skips
service vault keys no longer marked as secret, except for provisioned
connection strings and platform consumers’ capability tokens. If a service
or integration is missing and no extension owns its configuration or secret
rows, the release ignores those rows too. Configuration warnings identify
the affected components and keys without showing values. Applying leaves
the stored data in place. Duplicate or malformed rows still fail validation.

A release that removes a deprecated name raises its upgrade floor to at least
the release that introduced the replacement, so an instance can never skip the
releases that warned it: the update check refuses the candidate and names the
release to update to first.

Exceptions: a security necessity, or a new state epoch. Both are marked
`breaking` in the release notes. Names stored in the database are migrated by
SQL migrations. Surfaces the documentation marks as experimental are exempt.

## Reclaiming disk after an upgrade

Keep prior image digests and the matching database/configuration backup until
you have verified the release and completed your rollback window. The normal
prune command removes dangling images only:

```bash
docker image prune
```

It preserves images used by containers, but can remove untagged older images you
might want for rollback. It does not remove all unused tagged releases or clean
engine data. Avoid `docker system prune --volumes` as an upgrade cleanup step.

## Upgrading community extensions

Community extensions have their own versions and update workflow. Use
**Admin → Extensions** to preview and apply an update. The CLI also provides
`extensions list`, `extensions preview`, and `extensions update`, including explicit confirmation of
reviewed grants, code, settings and host ports. They authenticate like `update apply`: with
`--session-file` and the same private administrator session file, sent only to
`https://DOMAIN` or `--api-origin`. Follow
[Community extensions](../administration/community-extensions.md) for the
confirmation workflow.

Update offers compare semantic versions and show a changelog link before the
update. A new grant stops the update at review instead of extending approved
access automatically. If the API repeatedly restarts after an extension update,
three unclean exits in ten minutes after installed-code loading starts put the
next boot in [safe mode](../administration/safe-mode.md).

An accepted request queues work; check admin activity for completion before
retrying an interrupted request.

### Extensions a new release cannot run

An extension and each of its services and integrations states the extension
protocol it needs. A later OpenMapX release can stop providing a protocol
number, or refuse a manifest its rules accepted before; it then cannot run that
extension.

**Before the update.** The update check (**Admin → System → Updates**, or
`openmapx update apply`) lists the installed extensions the checked
release cannot run; the CLI also names the component and the protocol it needs.
The update is not blocked. The listing exists for named releases only. A channel build
publishes no protocol numbers, so for it the check reports the compatibility of
installed extensions as unknown.

**After the update.** In both cases the new release disables the extensions it
cannot run: their integrations are not loaded and their service containers are
removed, within minutes of the update completing, once the API can reach the
operations agent. Each one is listed under attention on the admin overview
(**… is disabled: this OpenMapX version cannot run it**) and marked on
**Admin → Extensions → Installed**. Nothing is deleted: the extension stays
installed, with its data, settings and repositories.

**What to do.** Update the extension to a version the release can run, which
enables it again, or uninstall it. **Enable** is refused while the release
cannot run it.

**Rolling back.** `openmapx control rollback` still works. It renders nothing:
it makes the previous release's configuration current again, which writes that
configuration's full service selection back, so the services the newer release
retired from it are selected again. An extension the newer release
disabled stays disabled after the rollback until an administrator enables it.

**`OPENMAPX_ENABLED_SERVICES`.** If that variable in `infra/docker/.env` names
a service the new release cannot run, every configuration change is refused, an
extension's disable included, and the attention item
**OPENMAPX_ENABLED_SERVICES names disabled or incompatible services** says which
ids. Remove them from the variable in `infra/docker/.env` (or remove the
variable, so the selection saved on the Services page applies), then run
`openmapx compose up` on the host. That recreates the operations agent with
the edited value; restarting it keeps the old one. The item clears within five
minutes. A service selection saved on the Services page needs no such step: the
operations agent takes the retired services out of it when it starts.

Two things to know about a rollback from a later release to this one:

- This release reads the answers of a newer operations agent and ignores what
  it does not know in them, so its API keeps working while the newer agent is
  still running during the rollback.
- Known limitation: this release does not know audit actions a later release
  adds. When the database keeps rows a later release wrote, this release's
  audit log (**Admin → Activity**) can fail to load until those rows are older
  than the audit retention or the later release runs again. Restoring the
  backup taken before the update avoids it.

### After an interrupted extension update

The operations agent installs each service repository as a transaction: it
keeps the previous checkout, and what `api` needs to undo the change, until
the change is settled. The extension's database record is the commit point. If
`api` or the agent stops mid-update, the next `api` start, and every
later extension install or removal, settles what was left: a change the
database recorded is kept, and any other is rolled back, restoring the previous
checkout, service selection and running containers. The agent keeps its note
about a rolled-back change until the selection is restored, so a failure part
way through is finished by the next attempt. Integration installs are
transactions in the agent too, settled the same way.

If the agent is unreachable when `api` starts, `api` logs
`Interrupted extension changes could not be recovered yet` and serves normally;
the next extension job retries the recovery and fails, without changing
anything, until it succeeds. Do not delete `.repository-*`, `.backup-*` or
`.stage-*` entries in `infra/docker/state/ops-agent/community/` by hand. The
agent removes leftover staging directories itself when it starts.

## Replacing the openmapx launcher

The host's `openmapx` launcher runs the CLI of a release image in a container
that mounts only the instance directory and the working directory, and runs as
the owner of `infra/docker/state`. It cannot write `/usr/local/bin`, so
`openmapx launcher install /usr/local/bin/openmapx` refuses. Write the
release's launcher to a file and install it from the host instead:

```bash
openmapx launcher print > openmapx.new && sudo install -m 0755 openmapx.new /usr/local/bin/openmapx
```

Use the same command when a release refuses the installed launcher's interface
version.

## Where to go next

- [Preparing data](./preparing-data.md): refreshing OSM extracts, GTFS
  feeds, and rebuilding engine indexes (a separate cadence from code upgrades).
- [Managing services](./managing-services.md): restarting, rebuilding, and
  the staggered-startup order for heavy engines.
- [Configuration](./configuration.md): the `infra/docker/.env` reference, in
  case an upgrade introduces a new required variable.
