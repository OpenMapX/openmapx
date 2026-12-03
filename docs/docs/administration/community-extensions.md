---
title: Community extensions
description: Inspect extension trust and host access, install or update components, and configure OpenConditions.
sidebar_position: 4
---

# Community extensions

Install community components through **Admin → Extensions** or
`pnpm openmapx ext`. An extension can contain integration artifacts, container
services, or both. An integration artifact can include backend code and browser
code.

:::warning[Review third-party code and access]

An integration's backend code (`dist/backend/index.mjs`) runs inside the
OpenMapX API process, with the same access as a built-in integration: to this
instance, its database, its credentials and its users' data. The host does not
sandbox it. Before loading a bundle, the API checks its imports and refuses one
that imports unbundled packages or OpenMapX internals; that check catches
packaging mistakes and is not a security boundary.

An integration's browser code (`dist/web/index.mjs`) adds UI to the web app and
to the mobile app's web view. It runs in every visitor's browser with the page's
full access: to the visitor's session, account and data on this instance. The
host does not sandbox it either. An integration ships browser code when its
`manifest.json` declares `frontend.entry`; once it is installed and enabled, the
public integration list (`GET /api/integrations`) names its `files.webEntry`.

Install only integrations you trust. Service containers also execute
third-party code; their sandbox restricts host access but does not audit their
behavior. A verified catalog entry means a maintainer reviewed that exact
version and the host checks its pinned bytes; it is not a security audit.
Review the integration source, service commit, container image, credentials,
network access and host ports before installation.

:::

## Trust tiers

Every extension carries a trust tier assigned by the host. A manifest cannot
grant its own trust:

| Tier          | Meaning                                                                      | Source                                                    |
| ------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------- |
| **built-in**  | Ships in the OpenMapX monorepo                                               | First-party                                               |
| **verified**  | Catalog authorization binds the exact manifest ID, version and SHA-256 bytes | An immutable default catalog with a digest-bound entry    |
| **community** | No verified catalog authorization                                            | Custom sources, unpinned entries or a direct manifest URL |

The default catalog does not make every entry verified. Direct URL installation
validates the fetched manifest and uses its actual identity, always at community
trust. Catalog installs continue to require matching identity, declared version
and digest where present. Verification is not a security audit. Verified and
community services receive the same community container sandbox.

### What earns the Verified tier

An entry is verified only when all of these hold, and the host checks the first
three itself:

1. The entry is in the **default catalog** and the host reads that catalog from an
   immutable URL, one that names an exact 40-character commit. A branch URL, a
   custom source or an `EXTENSION_CATALOG_URL` that can move never carries
   verified trust.
2. The entry names the exact manifest `id`, `version` and `manifest` URL, and the
   SHA-256 of the manifest bytes in `manifestSha256`. The host hashes the bytes it
   receives before parsing them and refuses a mismatch, a different `id` or a
   different `version`. An entry cannot declare its own `trust`.
3. The fetched manifest validates, and every integration artifact it names carries
   its own SHA-256.
4. An OpenMapX maintainer reviewed the extension against the review bar below
   before the entry was added to the catalog repository.

The review bar for step 4 covers what the digest cannot show. The reviewer reads
the manifest and everything it references at the pinned revisions:

- Each service repository is pinned to a full commit SHA, not a tag, branch or an
  omitted ref, and the reviewer has read the code and `Dockerfile` at that commit.
- The container image, requested host ports, grants (host directories,
  networks, database roles and host-level access), settings, environment and
  credentials, and outbound network access are what the extension's purpose needs.
- For each integration artifact, the reviewer has read both of its bundles, the
  backend bundle (`dist/backend/index.mjs`) and the browser bundle
  (`dist/web/index.mjs`), where it ships them, and their source, and its files
  match the digest. The browser bundle runs in every visitor's browser and in the
  mobile app's web view with the page's full access.
- The extension states the license and attribution of the data it serves.

Passing this review establishes who vouched for these exact bytes. It is not a
security audit, and a verified service runs in the same community container
sandbox as any other.

A verified entry reaches installations through a host release, not through the
catalog repository alone: the default catalog is pinned to a commit in the
OpenMapX source, so a new or changed entry becomes verified for users when that
pin is moved to a catalog commit containing it. A new version of an extension
needs its own reviewed entry with a new digest. Until the pin moves, the entry is
not offered as verified.

## Browsing and installing

Open **Extensions** in the admin panel. It has three tabs:

- **Browse**: cards for every extension in the merged catalog, with search and
  filters by trust tier and component type. Each card shows the trust badge, the
  component types it ships (service / integration), a [service security
  rating](#service-security-rating), and compatibility with your platform
  version. An incompatible, delisted, or security-flagged extension cannot be
  installed.
- **Installed**: what you have installed, each with its components expanded
  (service security rating inline), an **Update** action when a newer version is
  published, and **Uninstall**.
- **Sources**: the catalog sources the Browse list is merged from. The default
  OpenMapX catalog is built in and cannot be removed; you can add your own
  (HTTPS only, with no username, password, query, or fragment) and they appear
  as the **community** tier. The same locator rule applies to direct manifest
  URLs and every artifact or service repository declared by an extension.

Select an entry, inspect the preview and confirm the installation. For an
extension outside a catalog, use **Install from URL** with its `extension.json`
URL. Direct URL installs always have community trust.

## Standalone integrations

Use **Extensions → Install integration** for an integration that has no
`extension.json` bundle. Choose an HTTPS repository and optional ref, an HTTPS
artifact URL with its SHA-256, or a local `.tar.gz` archive. Archives are limited
to 200 MiB compressed and expanded. Symbolic links, unbundled backend source,
incompatible protocols and unsafe archive paths are rejected. A backend bundle is
accepted and runs in the API process with full access; a web bundle is accepted
and runs in every visitor's browser with the page's full access. Install only
integrations you trust.

**Review source** prepares the exact bytes without replacing the installed
integration. Check the integration ID, version, content digest and resolved Git
commit before installing. Reviews expire after ten minutes; review again if one
expires. Uploads remain private to the administrator who created them.

Installation runs as an Activity job and records community trust plus the actual
source provenance. The agent holds the component and uploaded artifact while the
API reloads the integration and records ownership. A confirmed failure restores
the original directory; an uncertain result keeps the original transaction held
for reconciliation. Closing the dialog only stops observation. Cancellation can
remain pending until restoration is confirmed. Retrying the same request observes
its existing job instead of installing twice.

In **Local integrations**, the inventory includes CLI-installed directories,
standalone owners, invalid legacy content and missing local files, independently
of catalog availability. A directory without an owner record shows its source as
unknown; to manage it from the admin panel, install it again with **Install
integration** so its provenance is recorded.

**Remove** requires confirmation of the reviewed content digest. The agent keeps
the original directory in quarantine until reload and ownership bookkeeping
complete. If CLI already removed the files, removal verifies their absence under
the same component lock before cleaning up the remaining standalone records.
A changed directory or foreign/catalog owner blocks the action. Invalid executable
legacy entries stay inert and require host inspection rather than privileged
execution or automatic deletion. Pending transactions show their original
Activity reference; an unknown result keeps the component held for reconciliation.
Standalone parents use this view rather than bundle update/uninstall controls.

The same operations are available on the CLI:

```bash
SESSION="$HOME/.local/state/openmapx/admin-session"
pnpm openmapx ext browse --session-file "$SESSION"                 # list the catalog
pnpm openmapx ext preview <catalog-id> --session-file "$SESSION"   # inspect the review and its fingerprint
pnpm openmapx ext install <catalog-id> --confirmation <fingerprint> --session-file "$SESSION"
pnpm openmapx ext preview https://example.com/my-ext/extension.json --session-file "$SESSION"
pnpm openmapx ext install https://example.com/my-ext/extension.json --confirmation <fingerprint> --session-file "$SESSION"
pnpm openmapx ext list --session-file "$SESSION"                   # what's installed
pnpm openmapx ext update <id> --session-file "$SESSION"            # update when it asks for nothing new
pnpm openmapx ext remove <id> --session-file "$SESSION"            # uninstall (removes its services + integrations)
pnpm openmapx extensions recover <jobId> --session-file "$SESSION" # retry a job pending recovery
```

The CLI acts as your administrator session, exactly as `pnpm openmapx system
update` does (see [Upgrading](../install/upgrading.md#3-apply-the-release)).
`--session-file` names a private file (owned by you, mode `0600`, one link)
that contains only a signed-in full administrator's Better Auth session cookie;
the CLI never discovers browser cookies or creates a session. Each action reads
it once and sends it, for all of that action's requests, only to the HTTPS API
origin `https://DOMAIN`, or the origin `--api-origin` names, with redirects
refused. The API's administrator-access rules apply as in the panel.
Every accepted install/update/remove is recorded in the audit log under that
administrator.

An install always acquires a fresh preview first, using the same API client and
selector as the subsequent write, and proceeds only with the confirmation of the
review you inspected. Pass each setting the review lists as required. A secret
setting is refused with `--set`, because the command line ends up in the
process list and the shell history: give it with `--set-file <key>=<path>`, or
with `--set-file <key>=-` to read it from standard input. A file may hold at
most 65,536 bytes, and exactly one trailing newline is removed from it:

```bash
pnpm openmapx ext preview <idOrUrl> --session-file "$SESSION"
pnpm openmapx ext install <idOrUrl> --confirmation <fingerprint> --set <key>=<value> --set-file <secretKey>=<path> --session-file "$SESSION"
# An update that asks for anything new needs a review of the same catalog ID:
pnpm openmapx ext preview <id> --session-file "$SESSION"
pnpm openmapx ext update <id> --confirmation <fingerprint> --session-file "$SESSION"
```

Without `--confirmation`, an update is queued directly, and its job refuses it,
before anything changes, when it adds a grant, a host port, a required
setting or an integration, adds code that runs in the API or in the browser to
an integration that had none, or comes from a source of another trust level;
the failure names what was added. With `--confirmation`, the update is checked
against that review before it is queued. By default an update first takes a
full backup named `pre-extension-update-<job id>`.

Use the `confirmation` fingerprint from the inspected output. Preview shows the
complete extension identity, source and source trust, each service's full
repository commit and image digest, its grants, all effective host/container
ports, bind addresses (including IPv6), protocols and full security rating,
including deployment variables and factors, the database roles with the
schemas they create and their search path, the settings, for an update what
changes against the installed version, and the warnings and problems.
Preview may fetch and stage repositories. Direct manifest URLs follow the same
review flow and always have community trust. Because install, and update with
`--confirmation` or `--set`, obtain another preview, respect the
one-preview-per-30-seconds limit after an explicit `ext preview` before
invoking them. A 429 exits without retrying; wait for its `Retry-After` before
a deliberate new invocation.

When the platform refuses an extension before there is a review (a reserved
id, a name or component another extension owns, a service repository or
integration archive that breaks the rules, a platform that is too old, a
delisted or critical extension), preview, install and update print its code
and its reason, for example `HTTP 400 EXTENSION_ID_RESERVED: "Extension id
\"catalog\" is reserved: …"`; the admin panel shows the same reason under
**This extension cannot be installed here** (for an update, **This extension
cannot be updated here**). A value a setting's target field
refuses is answered `INVALID_EXTENSION_SETTING` with the key and the reason,
before anything is queued.

Missing or mismatched confirmation fails with a nonzero exit before the write.
If the snapshot moves between inspection and install/update, run a new explicit
preview and review it before supplying its fingerprint. The CLI never copies a
fresh fingerprint into consent, offers no `--yes` bypass, and does not re-enqueue
a failed write. The worker remains the authority for host-port enforcement.

Read requests have a 30-second deadline; preview and install/update/remove
requests have finite 180-second deadlines, including response-body reading.
A timeout leaves the outcome uncertain and does not cancel host work. Check
**Admin → Activity** before deliberately retrying. HTTP 202 and the printed job
ID mean queued acceptance, not completion. The CLI exits after acceptance without
watching the job. Failed or invalid responses produce safe stderr and a nonzero
exit, without dumping API payloads. Respect 429 `Retry-After`; no command retries
automatically.

## What happens on install

Install is a queued orchestration with ownership records and recovery journals.
It attempts rollback on failure; a rollback or cleanup failure still requires
operator investigation. Do not assume a failed job left every component
unchanged.

When an undo step of a failed install or update cannot finish, the job does not
fail: it stays pending recovery, keeps what only it can settle, names what it
left behind in its result and on the attention list, and tries the failed undo
steps again 2, 10 and 30 minutes later. Every other extension change is refused
meanwhile, with a message that names the job. Once the automatic retries have
ended, resolve what blocks it (the job's log names each undo that failed), then
choose **Retry recovery** on the job in **Admin → Activity** or run
`pnpm openmapx extensions recover <jobId>`. Its next run tries at once, with a
fresh deadline for the operations it sends, and the retry schedule starts
again. Such a job cannot be cancelled: Activity offers no **Cancel** for it,
the API answers a cancel with `409 JOB_RECOVERY_PENDING`, also right after the
API restarts, because cancelling would leave its changes in place with nothing
to undo them.

A rollback undoes only the job's own change:

- **Service selection.** It works from the selection as it is when it runs,
  which can be long after the failure, and removes only the services the job
  added. A change you made in between stays. A service you deselected in
  between is left stopped instead of restarted; the job's log and result
  (`rollback.leftStopped`) name it, and selecting it again starts it. When the
  selection names a service that is no longer installed, the rollback stops
  without overwriting your choice and leaves
  `service selection: <id> is selected but no longer installed` behind:
  deselect it or install it again, then retry the recovery.
- **Volumes.** A failed first install removes the extension's volumes it
  created, never the ones kept from an earlier uninstall. A failed update
  removes the volumes the update created once the installed version runs
  again, never the installed version's.
- **Settings.** The rows the job added are removed and the stored rows stay as
  they were, including those a keep-data uninstall left for a reinstall. A
  failed update keeps a generated secret of a setting the installed version
  does not declare: that version never reads it, and the next attempt of the
  update gets the same value for the data its services set up with it.

The normal sequence is:

1. **Inspect + pin each service repository**: the operations agent
   shallow-clones the bundle's pinned tag or commit and validates the
   `service.json` of every service the bundle declares against the
   [service manifest](../developer/service-manifest.md) schema and the
   community sandbox. Other manifests in the repository are not installed and
   their contents are not validated, but each must still be a regular file of
   at most 1 MiB and counts against the repository's size limits; one that is
   not blocks the install. If a declared manifest fails or is missing, or a service id
   is already taken, the whole install is refused before anything changes. The
   job checks that the review is still current and refuses the install when
   the services ask for anything the confirmed review did not show. The
   security preview describes that exact commit, and only that commit is
   installed, into the agent's community store
   (`infra/docker/state/ops-agent/community/<url-hash>/`), managed by this
   extension, with the grants the administrator approved. Before the
   repository is installed, the extension's service ids, integration ids,
   database roles and schemas are claimed for it, and its settings are stored;
   a generated secret is created then, once.
2. **Provision database roles**: the operations agent creates each requested
   role (see [Database roles](../developer/service-manifest.md#database-roles))
   and keeps its password in its own state.
3. **Enable + render + start** the service(s): `compose render` regenerates the
   stack and the container is brought up. Database initialization and migration behavior belongs to the installed service;
   inspect its startup logs.
4. **Wait for health**: for up to 15 minutes. A service with a health check
   must be healthy; one without must be seen running, unchanged, for 30
   seconds. A service that Docker restarts fails the install at once (one with
   a health check at its third restart), and the install is rolled back.
5. **Install each integration artifact**: the operations agent downloads the
   `.tar.gz` (HTTPS only), verifies its SHA-256 before extraction, unpacks it
   into its integration store (`infra/docker/state/ops-agent/custom-integrations/<id>/`)
   and records the SHA-256 of every file it
   wrote. The integration host is then hot-reloaded.
6. **Record** the installed extension and its components.

The operations agent owns its community store,
`infra/docker/state/ops-agent/community/`, the way it owns
Docker and the generated configuration. `api` never writes there: it asks
the agent to inspect, install, settle or remove a repository, and reads the
installed community services back from it. Until a change is settled the agent
keeps the previous checkout for rollback and attempts recovery of interrupted
changes on startup. Recovery failures remain operator work.

The agent trusts an installed repository by content, not by file permissions.
When it installs a commit, its record (`community/.repository-<hash>.json` in that store)
lists each `service.json` it validated with that file's SHA-256, and the grants
the administrator approved for each service. The agent, the CLI it runs for
updates, builds and backups, and `pnpm openmapx` run from the checkout load
exactly those manifests, with those grants, and only while their bytes match:
a manifest the record does not list, or a repository directory without a
record, is never loaded. Changed bytes, or a record the agent did not write,
stop the agent from starting or authorizing anything, as an invalid manifest
always has; `pnpm openmapx` run from the checkout reports them and leaves the
community services out. Recover by deleting that
repository's directory and record in the community store and installing
the extension again. Records are the agent's own files: they must be owned by
its user and writable only by it. Repositories installed before records carried
digests are refused the same way. Both stores live in the agent's state
directory on the host, which is gitignored, so installs survive container restarts.

The agent owns its integration store,
`infra/docker/state/ops-agent/custom-integrations/`, the same way. It installs,
updates, rolls back and removes integrations; `api` mounts the store
read-only at `/app/custom_integrations` and
`pnpm openmapx integrations install` and `remove` ask the agent too. For each
integration the agent records the SHA-256 of every file it installed, in its
own state directory (`infra/docker/state/ops-agent/integrations/`), which no
other service mounts. The agent, and the CLI it runs, load an installed
integration's configuration schema only while its `manifest.json` has exactly
the recorded bytes; `api` serves only the files whose bytes match. File
owners and modes in the store decide nothing. An integration the
agent did not install, or whose files changed, is left out and reported (in the
agent's startup log and in **Run diagnostics**) without affecting the others.
Install it again to fix it.

Each record also names its owner: the extension that installed it, or the
operator for an install made with the CLI. Only that owner changes or removes
it, so an extension and a manual install don't replace each other by accident.

This is bookkeeping, not a security boundary: `api` and the CLI reach the
agent with the same credentials, and `api` can install any artifact as an
admin anyway. What the agent guarantees is that every installed file is one it
verified and recorded.

### The service sandbox

The sandbox is derived from provenance, not the manifest's `quality` label:
manifests loaded from the community store are third-party, must say `community`,
and the admin lists them as community. They may **not** use any `bindMounts`
entry: community service installation and updates reject every host bind mount,
including read-only mounts, with `community_bind_mount_forbidden`. Use a
namespaced named volume (`openmapx-<serviceId>-<suffix>`) for persistent service
state instead, or request a host directory with `requests.hostPaths`. They may
not use a deployment `envFile` or Compose-variable bind paths, and may not
request a host path that is, lies inside or contains the Docker socket, `/run`,
`/var/run`, `/var/lib/docker`, `/var/lib/containerd`, `/root/.docker`,
`/etc/docker`, `/proc`, `/sys`, `/dev` or a `.docker` directory
(`host_authority_path`). Host networking, `privileged: true`,
host devices, a GPU, added Linux capabilities, a logging driver and everything
under `requests` are grants: a community service with any of them is not
rendered into the stack until its installation has approved each grant. A
container granted host networking reaches the API from the `openmapx` bridge
gateway, which the default `TRUST_PROXY_RANGES` (`uniquelocal`) trusts, so it
counts as a trusted proxy and can choose the client address that rate limits
and the audit log see; approve it only for software you trust with the host. Network aliases may not collide with another
service id or alias. Every community service must declare a literal memory limit
in `container.memory` (for example `"512m"`); installation and updates reject a
service without one with `community_memory_limit_required`. The platform also
limits each community container to 512 processes and threads
(`deploy.resources.limits.pids`, beside the memory limit) and starts it with
`no-new-privileges`, so a runaway extension cannot take the host down or gain
privileges through a setuid binary. An instance holds at most 192 community
services (earlier releases allowed 256), so that with the built-ins every
service fits the operations agent's listings and the default extensions
subnet. The services granted `reachable-by-platform` share the
`openmapx-extensions` network, whose subnet `OPENMAPX_EXTENSIONS_SUBNET`
(default `10.231.0.0/24`) has room for its addresses less the network,
broadcast and gateway addresses, `api` and `data-manager`: 251 in a `/24`, 11
in a `/28`. The review refuses an install or update that would pass either
limit and names it. The platform also drops the `NET_RAW` capability,
which Docker grants by default, so a container on a network shared with other
extensions cannot forge packets to intercept their traffic; a service that
needs raw sockets requests the grant `capability:NET_RAW`. Operator configuration belongs in
`configSchema`; secret fields are delivered as `/run/secrets/<KEY>` with
`<KEY>_FILE` set. A community Git URL must also be `https://` on a short
allowlist of public hosts (`github.com`, `gitlab.com`, `codeberg.org`,
`bitbucket.org`, `git.sr.ht`). Local-file, SSH and intranet clone URLs are rejected.

### Service security rating

Each service component shows a deterministic **security rating** (1 to 8) computed
from its manifest and its grants. It starts at 5. A service that publishes no
host port gains 1; otherwise each published host port costs 1. At least one
host-level grant costs 2, at least one other grant costs 1, and referencing
deployment variables costs 2. The score is clamped to the 1 to 8 range. The
install review rates the grants a service requests; the list of installed
extensions rates the grants its installation approved. Prohibited community declarations still fail installation
regardless of score; the rating does not assess executable code. Integrations get
no numeric rating: an integration's backend code runs in the API process with
full access, which no declaration score can express. Their companion services use
the service rating instead.

### Install-time hardening

Integration artifacts are guarded on several fronts: only HTTPS artifact URLs are
accepted; a SHA-256 pin is mandatory and checked before extraction; artifacts
and their extracted contents are each capped at 200 MiB; an artifact must be a
gzip-compressed tar; tar extraction accepts
only regular files and directories, so it refuses path escapes (zip-slip),
absolute paths and every symbolic or hard link; and an artifact shipping a
`node_modules/` directory is rejected. A backend bundle is accepted only at
`dist/backend/index.mjs`, together with `migrations/*.sql` (stored with the
integration; a later release applies them) and `assets/**`, within the archive
limits, and runs in the API process with full access. Browser code is accepted
only as one bundled file at `dist/web/index.mjs`, which the manifest declares as
`frontend.entry`, together with `messages/<locale>.json`, within the archive
limits; any other file below `dist/web/` is rejected. It runs in every visitor's
browser and in the mobile app's web view with the page's full access. These
reduce the blast radius of a malformed
archive. They cannot establish that the author's code is safe.

The agent also refuses an archive it would not load, before it replaces
anything:

- an entry that is a symbolic link or a hard link;
- a `manifest.json` larger than 128 KiB or not UTF-8;
- a configuration schema the agent does not accept;
- an id longer than 64 characters, or the id of a built-in integration;
- more than 1,024 files, or more than 4,096 across all installed integrations;
- file paths and artifact URLs that, across all installed integrations, would
  not fit in the agent's one-shot inventory of them (about 640 KiB of paths,
  digests and URLs as JSON).

Installed files get fixed modes (`0755` for directories, `0644` for files),
whatever the archive declares.

### Preview, admission and failures

Extension previews have an independent limit of one request per 30 seconds per
network peer key. Install and update admission share a separate bucket with the
same limit. At the HTTP level, preview can therefore be followed immediately by
a deliberate install or update write. The CLI's install/update acquire their own
fresh preview, so after `ext preview` they must also respect the preview bucket.
Repeated requests in either bucket return 429 with
`Retry-After`; there is no automatic mutation retry. Administrator, CSRF and
broader API rate limits still apply.

Install, update and removal return a queued job ID (HTTP 202). Check Activity
for the terminal outcome. Dependency failures return bounded public messages;
manifest detail may still return an empty component list if resolution fails.
That fallback does not prove the extension has no components.

The internal operator CLI provides `ext preview <idOrUrl>` and
`ext install/update --confirmation <fingerprint>` as described above. Approval
of grants, host ports and settings is bound to the exact inspected snapshot and
is never granted automatically.

### Browser review and request lifetime

The administration page distinguishes catalog trust from revoked status and stale
revocation data. A missing manifest version appears as **Version unknown**. The
default catalog label does not assert that every entry is verified. Failed inventory/source reads show an error. Installed inventory is local and
remains readable when optional catalog acquisition fails; update availability
then becomes unknown (`hasUpdate: null`). Removal remains available. Unknown
version comparison is not evidence that the installed version is current.

The review dialog says what the extension's code and containers can reach, from
the facts of the review: code that runs in the API process has full access to
the instance and its users' data; browser code runs unsandboxed in every
visitor's page with the page's full access, so for an administrator it has
full access to the instance; host-level grants reach what they open on the
host; other services run in their own containers, isolated but for the access
listed. It claims full access, with a warning and the full acknowledgement, for
code in the API process, browser code or a host-level grant. It lists each integration with its archive digest and its code. For
each service it shows the exact repository commit, the image digest, the
rating with its factors and every grant in words, host-level grants first and
marked by an icon, with the scope an approval of host networking, a GPU or a
logging driver covers, a missing host directory and the schemas each database
role creates. It shows the effective host-port bindings (including protocol
and bind address), the warnings, the settings with where each value goes,
and, for an update, what changes and a ticked backup option. A community
extension needs the acknowledgement that you trust its author before it can be
installed or updated, whatever access it asks for; a review with problems has
no confirm action. After the
confirmation the dialog follows the job: it says when the services are being
waited for, explains a failure with the step and what its rollback left
behind, and offers **Retry recovery** for a job pending recovery. Secrets
typed into the dialog are sent at once or fail while offline, are cleared
after each request, and are never kept in the browser's offline cache.
Install and update have distinct confirmation actions. Editing a selector,
closing/reopening a dialog, switching tabs or API origins, selecting another row,
or receiving a changed catalog/installed snapshot retires the previous preview.
Confirmation uses the exact reviewed selector and fingerprint. A changed port
snapshot requires another deliberate review; confirmation is never automatic.

Browser reads have a 30-second deadline. Preview, mutation resolution and explicit
catalog refresh have a 180-second deadline. A timeout is an unknown result, not
host-job cancellation; check Activity before deliberately retrying. The longer
budget is not a guarantee for extensions with several repositories. Accepted jobs
continue to be observed by the administration layout after leaving the extension
view; all terminal outcomes refresh the originating extension/component state.

### Catalog document format

A catalog source serves one JSON object, the same format for the default catalog
and for custom sources:

```json
{
  "schemaVersion": 1,
  "extensions": [
    { "id": "example-extension", "name": "Example", "manifest": "https://…/extension.json" }
  ],
  "removed": [],
  "critical": []
}
```

`schemaVersion` is required and must be `1`; a host refuses a catalog with a
missing or different format version, as it refuses a bare list of entries.
`extensions`, `removed` and `critical` are optional. `removed` and `critical`
follow the rules of the [revocation feed](#publishing-a-revocation). Extension,
service and integration ids are lowercase slugs of at most 48 characters
(`^[a-z0-9]+(-[a-z0-9]+)*$`), and a verified entry's `version` is a semantic
version.

### Catalog source changes and refresh

A successful source edit invalidates the cached catalog before persisting the
new source list. An older in-flight build cannot republish against changed source
or catalog bytes. Concurrent edits or refreshes can therefore fail with a safe
error: read the current state before deliberately trying again. No mutation is
automatically retried, and unavailable source storage cannot acknowledge an edit
or an explicit refresh.
Removing an absent source remains a no-op; the default source remains built in.

A fully successful empty refresh replaces the previous catalog. If any catalog
source acquisition fails and the assembled result is empty, refresh fails and
leaves the existing snapshot, including its denials, untouched. Nonempty partial
results retain their existing behavior; a returned entry count does not prove
that every source was fetched. Moving-feed stale status remains independent.
A storage or refresh error is not evidence that the catalog is empty.

## Updating, uninstalling, and the kill-switch

- **Update** applies the catalog's current authorized bundle through the same
  preview and confirmation flow. Verified entries bind manifest ID, version and
  digest; a moving manifest cannot choose a new verified version by itself.
  Unverified entries can use manifest metadata for version discovery. Inspect
  the resulting preview before consent.
- **Uninstall** removes the extension's running parts: it stops and removes
  its service containers, drops the cloned repos and the integrations it placed,
  removes its networks, re-renders compose, and reloads the integration host.
  Standalone installs of the same component are left alone. It keeps the
  extension's data: its settings (generated secrets included), database roles
  and their schemas, named volumes and the names it claimed, so installing it
  again finds them, and no other extension can take those names. This release
  has no action that removes an extension's data, in the admin panel, the API
  or the CLI; a later release adds one.
- **Settings** of an extension are entered in its install or update review.
  After the install, this release changes them only through
  `PUT /api/admin/extensions/<id>/settings` (with an `Idempotency-Key` header);
  the admin panel opens no settings dialog yet and the CLI has no command for
  it. A component field or credential that an extension setting manages is
  labelled **extension setting** in the service and integration forms, which
  refuse to change it.
- The catalog and a separate **revocation feed** can carry a **kill-switch**. An
  extension listed as `removed` is shown as delisted and cannot be installed or
  updated. One listed as `critical` refuses preview, new installation and update
  admission. The worker rechecks before installation effects and before
  committing installed state, including when an advisory arrives while a job is
  queued. A critical entry without `maxVersion` blocks every version; one with
  `maxVersion` blocks that version and every earlier one by semantic-version
  order, so a fixed later release can be installed while the advisory stays in
  place. A version that is not a semantic version is always blocked. Otherwise
  wait for the advisory to be cleared before trying another deliberate install
  or update. Removal remains available.
  A revocation does not stop or remove a copy that is already installed. An
  advisory is checked against the installed version as well as the offered one:
  when it covers the installed version, the **Browse** card shows the extension
  as revoked and the **Installed** tab names the advisory, even when the
  catalog already offers a fixed version. Update to that version, or remove an
  extension that is revoked.
- When the catalogs and the revocation feed carry several `critical` entries for
  one extension, the widest one applies: an entry without `maxVersion` wins over
  any entry with one, and otherwise the highest `maxVersion` wins. A later source
  can add a denial but never narrow one.
- If the revocation feed cannot be refreshed, or answers with something that is
  not a valid denial list, known cached denials remain effective and the API
  reports stale revocation data. Browse then shows a stale-data warning on the
  page and on every entry that is not revoked, beside its tier, so "could not
  check" never reads as "clean". An empty list is a fresh answer and shows no
  warning.

### Publishing a revocation

The revocation feed is `revocations.json` on the `main` branch of the
`community-extensions` repository, read from
`https://raw.githubusercontent.com/openmapx/community-extensions/main/revocations.json`.
Set `EXTENSION_REVOCATION_URL` to read a different feed. It is deny-only: it can
block an extension but never add one, change a manifest or raise trust. It takes
effect on installations without a release, once GitHub serves the new file, which
can take a few minutes.

```json
{
  "schemaVersion": 1,
  "removed": [{ "id": "example-extension", "reason": "Abandoned by its maintainer" }],
  "critical": [
    {
      "id": "another-extension",
      "reason": "Exfiltrates credentials",
      "maxVersion": "1.2.0"
    }
  ]
}
```

- `schemaVersion` is required and must be `1`. A host refuses a document with a
  missing or different format version and keeps its last good denials, so a
  later format never silently reads as "nothing revoked" on an older host.
- `removed` delists an extension. `critical` is a security advisory.
- Both lists are optional; a feed with neither is valid and empty. `id` is
  required on every entry and `reason` is optional text. `maxVersion` on a
  `critical` entry is optional and must be a semantic version such as `1.2.0`;
  it names the newest affected version.
- `maxVersion` is for an extension whose author shipped a fix. The version it is
  compared with is the one the extension declares about itself: for an
  installation from a direct manifest URL, that is whatever the fetched manifest
  says. An author can step past a bounded advisory by publishing a higher
  version number, so list a hostile extension without `maxVersion`, or under
  `removed`.
- The whole document is validated. One malformed entry makes installations treat
  the entire feed as unreadable and keep their last good denials, so validate
  before merging.
- To lift a revocation, delete its entry. The feed carries no expiry.

Revoke by merging a change to `revocations.json`; do not edit the catalog entry to
revoke it, because the default catalog is pinned and only changes with a release.

:::note[An extension-managed service repo is pinned]
Service repos installed as part of an extension are pinned and marked
managed-by-extension. Update them through the extension (which re-pins every part
together). A manual refresh of a managed repository is refused.
:::

## Example: OpenConditions

[OpenConditions](https://github.com/openconditions/openconditions) supplies
container services. OpenMapX's built-in `openconditions` integration reads its
road conditions, hazards, fuel, charging, parking, cameras, message signs,
road weather, service vehicles and border-crossing data. The companion
contributions API accepts crowd reports. Which data is usable depends on the
installed release, feed credentials, source policy and publication state.

:::caution[No OpenConditions release can be installed on this version]
The published OpenConditions releases rely on per-service network bridges that
this version of OpenMapX no longer has, and they request none of the grants
that replace them. No published OpenConditions release can be installed on, or
keeps working on, this version; an OpenConditions release that requests its
grants (0.9.0) is needed. Until it is published, do not install the
OpenConditions entry of the default catalog. The
manual steps of earlier OpenMapX versions (database roles created by hand, a
`DATABASE_URL` credential, bridges to built-in services) do not apply to this
version; they are in the documentation of those versions.
:::

Once such a release is in the catalog, it is installed like any other
community extension, and this version of OpenMapX does for it what earlier
versions left to the operator:

1. Inspect the review. It names each service's grants, for example
   `platform-service:postgis`, `reachable-by-platform` and the database roles
   the services ask for with the schemas they create, and the settings the
   release declares with where each value goes. Confirm only what you
   reviewed:

   ```bash
   SESSION="$HOME/.local/state/openmapx/admin-session"   # your administrator session cookie
   pnpm openmapx ext preview openconditions --session-file "$SESSION"
   # After reviewing the preview, wait for its preview rate-limit window if needed:
   pnpm openmapx ext install openconditions --confirmation <fingerprint> --set <key>=<value> --set-file <secretKey>=<path> --session-file "$SESSION"
   ```

   In the admin panel, the same review asks for the required settings and the
   acknowledgement. Secrets the release marks as generated are created once by
   the platform and kept across updates.

2. The install provisions each requested database role with a password the
   operations agent generates, hands the service its connection string as a
   Docker secret, starts the services and waits until they are healthy. Do not
   create roles or set `DATABASE_URL` yourself.
3. Data Manager reads live traffic from the installed service that provides
   `road-conditions-feed` (see below), with the token the release's settings
   give it.
4. The API's built-in `openconditions` integration still reads its endpoints
   and tokens from `infra/docker/.env` (below); set them and recreate the API.

Follow the job in **Activity**. A completed installation does not prove that
the feed credentials are valid; check each service's health and logs.
OpenConditions' own rules still apply, for example that an instance id, once
recorded, must never change; read the release's own documentation before the
first start.

### What OpenMapX reads from OpenConditions

This describes the current behaviour of this version; it does not depend on an
OpenConditions release.

The API's built-in `openconditions` integration and its contributions relay
read their endpoints and tokens from `infra/docker/.env`:

```bash
OPENCONDITIONS_URL=http://openmapx-openconditions-ingest:4100
OPENCONDITIONS_CONTRIBUTIONS_URL=http://openmapx-openconditions-contributions-api:4200
OPENCONDITIONS_OPERATOR_TOKEN=
OPENCONDITIONS_RELAY_TOKEN=<the contributions service's relay token>
```

The relay token must equal the one the contributions service has: the API
relays crowd reports from browsers and never forwards the reporter's address,
and with the token the contributions service counts the API's requests in a
relay bucket instead of as one address. With two different values, enrollment
for the whole instance stops at that service's per-address limit. After a
change, recreate the API as described under [Applying a change](#applying-a-change).
A blank operator token does not enable restricted feeds; configure it
deliberately on both sides when your source terms permit operator-scope access.

Data Manager reads none of these. It reads live traffic from whichever
installed service provides the `road-conditions-feed` capability, at the
address the platform renders into its `OPENMAPX_CAPABILITY_ENDPOINTS`, with
the token an extension setting gives it (see
[Providing a capability to the platform](../developer/service-manifest.md#providing-a-capability-to-the-platform)).

Data Manager treats the feed as input from a community container: it stops
reading a document that grows past its size limit (32 MiB, 64 MiB for the
predicted profiles), stalls or takes too long, does not follow redirects, and
refuses a document of unexpected shape, a conditions document of more than
10,000 rows or a profiles document of more than 65,536 profiles. Its log
then names the capability and the providing service, and the live writer keeps
the last good conditions for a few minutes. A malformed
`OPENMAPX_CAPABILITY_ENDPOINTS` stops Data Manager at start; applying the
`data-manager` service again renders it.

Each community service has its own network, and no built-in service joins it.
An extension reaches platform services only through the fixed extension
networks, and only with grants an administrator approves when installing it:
`platform-service:postgis` and `platform-service:overpass` join the service to
the network of that built-in, `reachable-by-platform` lets the API and Data
Manager reach it, and `peer-services` joins it to the other services of the
same extension. Built-in manifests no longer list OpenConditions services by
ID. Community services receive no platform public proxy route. See
[Grants and networks](../developer/service-manifest.md#grants-and-networks).

#### The operator token

Set the same `OPENCONDITIONS_OPERATOR_TOKEN` in the ingest service's
**Credentials** and in OpenMapX's `.env`. The API sends it as a bearer token.
Data Manager does not read `.env` for it: it sends the token an extension's
settings give it for the feed, and reads in public scope without one. The
ingest service requires at least 32 characters when configured;
its credential is separate from the consumers' environment value.

Operator scope includes feeds withheld from public redistribution. The reviewed
OpenConditions configuration includes Tankerkönig (recipient restrictions),
OpenStreetMap-derived records (ODbL obligations), E-Control (unasserted API terms)
and restricted feeds in other domains. The token grants technical access; it
does not grant redistribution rights. Review each installed source's terms,
retention, attribution and permitted recipients before exposing its data.

| Ingest credential state            | Result for OpenMapX requests                                                |
| ---------------------------------- | --------------------------------------------------------------------------- |
| Unset                              | Public scope, restricted sources withheld and ordinary public rate limiting |
| Matches the consumer token         | Operator scope; restricted feeds can be returned                            |
| Set but different                  | Bearer reads fail with 401                                                  |
| Set but shorter than 32 characters | Ingest refuses startup                                                      |

When restricted data is missing, inspect the service's scope and provider status
before treating it as a geographic coverage gap. Public scope does not establish
that a region has no stations or conditions. Rotate the ingest credential and
consumer environment together, allowing for the brief mismatch while containers
are recreated.

#### Applying a change

For non-secret settings, **Save** stores the edit and publishes the host
configuration generation; **Save & apply** also queues recreation of the selected
service. Credential changes queue their own apply. Check Activity for completion.
These actions do not recreate every consumer of that service.

After editing `OPENCONDITIONS_URL`, `OPENCONDITIONS_CONTRIBUTIONS_URL` or the
consumer token in the host `.env`, recreate the API from the repository
checkout:

```bash
pnpm openmapx services start api
```

Host renders preserve settings and service secrets from the last published
configuration generation; they do not silently replace all admin values with
defaults. An unpublished database edit is not available to the CLI. Environment
overrides come from the host during CLI rendering; an API process cannot see
new `.env` lines until it is recreated.

Once an installable OpenConditions release runs, for heavier OSM acquisition,
point its ingest service at a self-hosted Overpass.
OpenMapX's own `OVERPASS_URL` does not configure that service. Set its base URL
(or full interpreter URL) and allow the private host in the service's egress
settings:

```bash
SERVICE_OPENCONDITIONS_INGEST_OVERPASS_URL=http://openmapx-overpass:80
SERVICE_OPENCONDITIONS_INGEST_OPENCONDITIONS_EGRESS_ALLOWED_HOSTS=openmapx-overpass
```

Address built-in services by their `openmapx-<service-id>` names, as here.
OpenMapX refuses to install a community service whose environment, command or
configuration defaults reach a built-in service by its bare ID, such as
`postgis` or `overpass`.

Then run `pnpm openmapx services start openconditions-ingest` or apply the
corresponding settings in the admin form. Verify the resolved source and the
resulting container logs.

For the author-and-operator
walkthrough of how an extension is built and bundled into one `extension.json`,
see [Building an external extension](../developer/building-an-external-extension.md).

## Where to go next

Use [Managing services](../install/managing-services.md) for host operations or
[Services administration](./services-administration.md) for the panel.
Extension authors should follow
[Building an external extension](../developer/building-an-external-extension.md).
