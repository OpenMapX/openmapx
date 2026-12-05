---
title: Community extensions
description: Inspect extension trust and host access, install or update components, and configure OpenConditions.
sidebar_position: 4
---

# Community extensions

Install community components through **Admin → Extensions** or
`openmapx extensions`. An extension can contain integration artifacts, container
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
| **verified**  | Catalog authorization binds the exact manifest ID, version and SHA-256 bytes | A default catalog entry that pins its manifest by hash    |
| **community** | No verified catalog authorization                                            | Custom sources, unpinned entries or a direct manifest URL |

The default catalog does not make every entry verified. Direct URL installation
validates the fetched manifest and uses its actual identity, always at community
trust. Catalog installs continue to require matching identity, declared version
and digest where present. Verification is not a security audit. Verified and
community services receive the same community container sandbox.

### What earns the Verified tier

An entry is verified only when all of these hold, and the host checks the first
four itself:

1. The entry is in the **default catalog**. Which address that catalog is read
   from does not matter: its `main` branch, the commit this release records, or
   the address `EXTENSION_CATALOG_URL` names (see
   [Where the default catalog is read from](#where-the-default-catalog-is-read-from)).
   An entry of a source you added is never verified.
2. The entry names the exact manifest `id`, `version` and `manifest` URL, and the
   SHA-256 of the manifest bytes in `manifestSha256`. The host hashes the bytes it
   receives before parsing them and refuses a mismatch, a different `id` or a
   different `version`: such an extension is not installed at a lower tier, it is
   not installed. An entry cannot declare its own `trust`. An entry of the default
   catalog without `manifestSha256` is listed as community.
3. The manifest pins every service to a full 40-character commit. The host
   refuses a verified manifest that names a tag, a branch or no `ref` for a
   service (`Verified extension must pin every service to a full commit`), and
   the install compares that commit with the one the operations agent fetched.
4. The fetched manifest validates, and every integration artifact it names carries
   its own SHA-256.
5. An OpenMapX maintainer reviewed the extension against the review bar below
   before the entry was added to the catalog repository.

The host cannot check step 5. In the default setting it reads the catalog's
`main` branch, so whoever can write that branch of the catalog repository
decides which entries are verified; see
[Where the default catalog is read from](#where-the-default-catalog-is-read-from)
for the setting that fixes the catalog to the state this release recorded.

The review bar for step 5 covers what the digest cannot show. The reviewer reads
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

A new version of an extension needs its own reviewed entry with a new digest.

### Where the default catalog is read from

The setting **Extension catalogue source** (`extensions.catalogSource`, under
**Admin → Extensions → Sources** on the default catalog's row, or under
**Admin → Settings**) chooses the address:

| Value              | What the store reads                                                                                                                            |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `latest` (default) | `catalog.json` on the `main` branch of `openmapx/community-extensions`. A reviewed entry is offered as soon as it is merged, without a release. |
| `pinned`           | The same file at the commit this OpenMapX release records. The catalog changes only when you upgrade OpenMapX.                                  |

With `latest`, when the `main` branch cannot be read or serves a document this
host refuses (an error status, another `schemaVersion`, something that is not a
catalog), the store reads the recorded commit instead, says so on the **Browse**
tab, and tries `main` again within the hour. Both addresses need network access
to `raw.githubusercontent.com`. When neither can be read, the store shows only
what is installed, plus the entries of the sources you added, none of which is
verified; the **Installed** tab keeps working.

What `latest` means for trust: the host still checks every verified entry's hash
pin and commit pins, but which entries exist is decided by the current content
of the catalog repository's `main` branch. Somebody who can write that branch can
add a verified entry that pins a manifest and commits of their choice. What
limits this is that repository's access control and review, the
[revocation feed](#publishing-a-revocation) and this setting: with `pinned`, only
the entries a release recorded are offered as verified. `pinned` does not cover
the revocation feed, which is always read from the `main` branch.

`EXTENSION_CATALOG_URL` (see [Configuration](../install/configuration.md))
replaces both addresses and the setting, with no fallback: when that address
cannot be read, the default catalog is unavailable. The Sources tab then shows
**Set by EXTENSION_CATALOG_URL**. Entries of the catalog at that address are
verified under the same rules as above.

:::caution[OpenConditions 0.8.2 cannot be installed as verified]
The catalog lists OpenConditions 0.8.2 with a hash-pinned manifest, but that
manifest does not pin its service repository to a commit. This version of
OpenMapX refuses to install it (`Verified extension must pin every service to a
full commit`). A later OpenConditions release whose manifest pins its services
to commits is needed; until the catalog lists one, OpenConditions cannot be
installed from the catalog.
:::

## Browsing and installing

Open **Extensions** in the admin panel. It has three tabs:

- **Browse**: cards for every extension in the merged catalog, with search and
  filters by trust tier and component type. Each card shows the trust badge, the
  component types it ships (service / integration), a [service security
  rating](#service-security-rating), and compatibility with your platform
  version. An incompatible, delisted, or security-flagged extension cannot be
  installed.
- **Installed**: what you have installed, each with its state (enabled, or
  disabled and why), its components expanded (service security rating inline),
  and the actions **Update** when a newer version is published, **Enable** or
  **Disable**, **Settings** when the extension declares any, and **Uninstall**.
  Below the list, **Data kept from uninstalled extensions** names the
  extensions whose data an uninstall kept.
- **Sources**: the catalog sources the Browse list is merged from. The default
  OpenMapX catalog is built in and cannot be removed; its row chooses
  [where it is read from](#where-the-default-catalog-is-read-from). You can add
  your own sources (HTTPS only, with no username, password, query, or fragment)
  and they appear as the **community** tier. The same locator rule applies to
  direct manifest URLs and every artifact or service repository declared by an
  extension. The sources you add are stored in the database and are part of
  database backups.

Select an entry, inspect the preview and confirm the installation. For an
extension outside a catalog, use **Install from URL** with its `extension.json`
URL. Direct URL installs always have community trust.

Update offers compare semantic versions, and the review shows a changelog link
before updating. Pre-release offers require **Show pre-releases** for that
extension. Enable and disable apply to the whole extension, including all its
integrations and services.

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
pnpm openmapx extensions browse --session-file "$SESSION"                 # list the catalog
pnpm openmapx extensions preview <catalog-id> --session-file "$SESSION"   # inspect the review and its fingerprint
pnpm openmapx extensions install <catalog-id> --confirmation <fingerprint> --session-file "$SESSION"
pnpm openmapx extensions preview https://example.com/my-ext/extension.json --session-file "$SESSION"
pnpm openmapx extensions install https://example.com/my-ext/extension.json --confirmation <fingerprint> --session-file "$SESSION"
pnpm openmapx extensions list --session-file "$SESSION"                   # what's installed
pnpm openmapx extensions update <id> --session-file "$SESSION"            # update when it asks for nothing new
pnpm openmapx extensions disable <id> --session-file "$SESSION"           # stop it, keep it installed
pnpm openmapx extensions enable <id> --session-file "$SESSION"            # start it again
pnpm openmapx extensions remove <id> --keep-data --session-file "$SESSION"   # uninstall, keep its data
pnpm openmapx extensions remove <id> --remove-data --session-file "$SESSION" # uninstall and delete its data
pnpm openmapx extensions purge <id> --session-file "$SESSION"             # delete the data an uninstall kept
pnpm openmapx extensions prereleases <id> on --session-file "$SESSION"    # offer its pre-release versions
pnpm openmapx extensions recover <jobId> --session-file "$SESSION" # retry a job pending recovery
```

`extensions remove` needs exactly one of `--keep-data` and `--remove-data`.
`--remove-data` and `purge` delete data for good and ask for a typed `y`, or
`--yes`. The [CLI reference](../developer/cli-reference.md) lists every command.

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
pnpm openmapx extensions preview <idOrUrl> --session-file "$SESSION"
pnpm openmapx extensions install <idOrUrl> --confirmation <fingerprint> --set <key>=<value> --set-file <secretKey>=<path> --session-file "$SESSION"
# An update that asks for anything new needs a review of the same catalog ID:
pnpm openmapx extensions preview <id> --session-file "$SESSION"
pnpm openmapx extensions update <id> --confirmation <fingerprint> --session-file "$SESSION"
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
one-preview-per-30-seconds limit after an explicit `extensions preview` before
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
exit, without dumping API payloads. Lifecycle commands (`install`, `update`,
`remove`, `enable`, `disable`, `purge`) honour a `429` `Retry-After` once
(capped at 60 seconds) and retry once; other commands do not retry
automatically.

## What happens on install

Install is a queued orchestration with ownership records and recovery journals.
Before it queues, resolution and verification produce a review of components,
backend/browser code, grants, ports and required settings, with one full-access
notice and a community acknowledgement. The administrator supplies required
human inputs; the platform provisions generated values before enabling.
Optional services are registered and shown in review but not started; enable
them later in Services. Installation finishes only after enabled services pass
the health/running checks below.

It attempts rollback on failure; a rollback or cleanup failure still requires
operator investigation. Do not assume a failed job left every component
unchanged.

When an undo step of a failed install or update cannot finish, the job does not
fail: it stays pending recovery, keeps what only it can settle, names what it
left behind in its result and on the attention list, and tries the failed undo
steps again 2, 10 and 30 minutes later. Every install and update, and every
change of the same extension, is refused meanwhile, with a message that names
the job; another extension can still be disabled, enabled or uninstalled. Once
the automatic retries have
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

### The default container and grants

An extension's approved grants are stored with its installation. An update
asking for a grant not yet approved stops for a new review showing the difference.
The grant identifiers are:

| Access                               | Grant                                            |
| ------------------------------------ | ------------------------------------------------ |
| Read-only/read-write host directory  | `host-path:<source>:ro`, `host-path:<source>:rw` |
| Host networking                      | `host-network`                                   |
| Device, GPU                          | `device:<path>`, `gpu`                           |
| Each added Linux capability          | `capability:<NAME>`                              |
| Privileged container, logging driver | `privileged`, `logging`                          |
| Platform service network             | `platform-service:<id>`                          |
| Platform access to the extension     | `reachable-by-platform`                          |
| Services of the same extension       | `peer-services`                                  |
| Database role                        | `database-role:<name>`                           |

`reachable-by-platform` shares `openmapx-extensions` with API, data-manager and
other granted extensions, which can reach each other. A platform-service grant
shares `openmapx-ext-<platform-service-id>` with that built-in and other
extensions granted it; do not rely on the network for authentication.
`peer-services` uses `openmapx-peers-<extensionId>`. A service cannot claim a
built-in service's id. Docker socket, secrets-directory and agent-state access
remain unrequestable. See [the full grant model](../developer/service-manifest.md#grants-and-networks).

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
`dist/backend/index.mjs`, together with `migrations/*.sql` (the host applies
them when the integration loads) and `assets/**`, within the archive
limits, and runs in the API process with full access. Browser code is accepted
only as one bundled file at `dist/web/index.mjs`, which the manifest declares as
`frontend.entry`, together with `messages/<locale>.json`, within the archive
limits; any other file below `dist/web/` is rejected. It runs in every visitor's
browser and in the mobile app's web view with the page's full access. These
reduce the blast radius of a malformed
archive. They cannot establish that the author's code is safe.

The agent records the SHA-256 of declared entry files; the API verifies their
bytes again before loading them.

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
fresh preview, so after `extensions preview` they must also respect the preview bucket.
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
follow the format of the [revocation feed](#publishing-a-revocation); a catalog's
own block refuses installs and updates and never disables an installed copy.
Extension, service and integration ids are lowercase slugs of at most 48
characters (`^[a-z0-9]+(-[a-z0-9]+)*$`), and a verified entry's `version` is a
semantic version.

An entry may also carry:

- `"prerelease": true` marks a pre-release. Whether an entry is a pre-release
  is decided by this flag, not by the version string: an entry with version
  `3.0.0-beta.2` and no `"prerelease"` flag is offered to everyone as a regular
  entry, and any value other than `false` hides it behind the opt-in. A catalog
  may list one stable entry and one pre-release entry for the same id; further
  entries for that id are ignored, and so are a later source's entries for an
  id an earlier source lists. The pre-release is offered only for an extension
  whose **Show pre-releases** switch you turned on, and only while its version
  is higher than the stable entry's. An extension with only a pre-release entry
  is not listed. Turn its pre-releases on with
  `openmapx extensions prereleases <id> on`; the store shows the switch only for
  extensions it lists or that are installed.
- `"changelog"` is an HTTPS link to release notes, shown as **What's new** and in
  the review. A link that is not HTTPS is dropped. A manifest's own `changelog`
  takes precedence in the review.
- `"platform"` and `"webPlatform"` on a verified entry declare the extension
  and browser protocol versions it requires; the host reads them to mark an
  entry incompatible in the catalogue before fetching its manifest.

### Catalog source changes and refresh

The sources you add are rows in the database, so they survive without Redis and
are restored with a database backup. Redis only caches the merged catalog: for
24 hours, or for one hour when the default catalog had to be read from the
recorded commit or could not be read at all. Without Redis every read fetches
the catalogs, and **Refresh catalog** is refused.

A cached catalog is used only for the sources it was built from, so adding or
removing a source, or changing where the default catalog is read from, makes
the next read build it anew. Concurrent refreshes can fail with a safe error:
read the current state before deliberately trying again. No mutation is
automatically retried.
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
  **Update** is offered when the catalog's version is higher than the installed
  one by semantic-version order. An entry that is pinned anew at the same
  version offers no update, and a version that is not a semantic version on
  either side leaves the comparison unknown. Updating a disabled extension
  enables it.
- **Settings** of an extension are entered in its install or update review.
  Afterwards, **Settings** on its row under **Installed** opens them; the API
  route is `PUT /api/admin/extensions/<id>/settings` (with an `Idempotency-Key`
  header), and the CLI has no command for it. A component field or credential
  that an extension setting manages is labelled **extension setting** in the
  service and integration forms, which refuse to change it.
- One change of an extension at a time: while an install, update, enable,
  disable, uninstall or data removal of an extension is queued or running,
  another change of the same extension is refused (`409 EXTENSION_JOB_ACTIVE`).
  Wait for the job in **Activity**.

### Disabling and enabling

**Disable** leaves the extension installed and stops it: its integrations are
left out of every load and its service containers are removed. Its data,
settings, repositories and the access you approved at install stay. The API
records the disabled state before it asks the operations agent for anything, so
the integrations stay out even when the agent cannot be reached; the API
finishes a disable that stopped half way on its own, at its next start or with
the daily check.

**Enable** starts it again as a job: it selects and starts the extension's
required services, waits until they are healthy and loads its integrations.
Enabling grants nothing new. When a service does not start or become healthy,
the job removes what it started and leaves the extension disabled. Erasure
requests that arrived while it was disabled run once its integrations load.
Enable is refused for an extension this OpenMapX version cannot run (update or
uninstall it instead), and needs an acknowledgement for one a security advisory
covers (see [Revocations and installed extensions](#revocations-and-installed-extensions)).

The **Installed** tab says why an extension is disabled: by you, by a security
advisory, or because this OpenMapX version cannot run it (see
[Upgrading](../install/upgrading.md#extensions-a-new-release-cannot-run)).

### Uninstalling, and what happens to the data

**Uninstall** always removes the extension's running parts: its service
containers, the cloned repositories, the integrations it placed and its
networks. Standalone installs of the same component are left alone. You choose
what happens to its data, in the dialog or with `--keep-data` or
`--remove-data`; there is no default, and the API refuses a request without the
choice.

| Choice          | What it does                                                                                                                                                                                                                                                                                                         |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Keep data**   | Keeps its named volumes, its settings and generated secrets, its stored configuration and credentials, its database roles with their schemas, its integrations' database schemas, and the names it claimed. Installing an extension with the same id again finds them; no other extension can take those names.      |
| **Remove data** | Deletes all of that: the volumes, the database roles and every schema they were given, the integrations' schemas and bookkeeping, the settings and generated secrets, the stored configuration and credentials, and the name claims. Erasure requests still owed over that data are settled by deleting it. No undo. |

Neither choice touches backups made earlier, the audit trail or the jobs in
**Activity**. A backup made before the removal still contains the data.
Acknowledgements of security advisories end with the uninstall in both cases.

**Keep data** is refused while erasure requests for the extension's data have
not been carried out (`409` with the number). Enable the extension so they can
run, or remove the data.

Data an uninstall kept is listed under **Data kept from uninstalled
extensions** on the **Installed** tab. **Remove data** there, or
`openmapx extensions purge <id>`, deletes it later; the request is refused for an
extension that is installed and for an id of which nothing is kept.

A removal can be refused, before it starts or part way. What was not deleted
stays listed as kept data, the refusal or the failed job in **Activity** names
the reason, and you remove the data again once the cause is gone:

| The refusal says                                                                | What to do                                                                                                                                                                                |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Database role "…" is in use`                                                   | Another session, such as a running backup, held a lock on its data. Nothing was removed from that role. Wait until the backup or session has finished.                                    |
| `Database role "…" still owns objects in another database`                      | A restore kept the replaced database as `openmapx__previous`. Drop it first (see [Backup and restore](./backup-and-restore.md)); nothing was removed from that role.                      |
| `Volume … is still in use`, `Network … is still in use`                         | A container outside the extension still uses it. Stop or remove that container.                                                                                                           |
| `Job … has not finished undoing a change of extension "…"` (before any removal) | An earlier change of this extension failed and its rollback is not finished. Resolve what blocks it and use **Retry recovery** in Activity or `pnpm openmapx extensions recover <jobId>`. |

When the uninstall itself succeeded and only the data removal was refused, the
extension is uninstalled and its remaining data is kept.

### Revocations and installed extensions

The catalogs and a separate **revocation feed** can deny extensions. An
extension listed as `removed` is shown as delisted and cannot be installed or
updated. One listed as `critical` refuses preview, new installation and update
admission. The worker rechecks before installation effects and before
committing installed state, including when an advisory arrives while a job is
queued. A critical entry without `maxVersion` blocks every version; one with
`maxVersion` blocks that version and every earlier one by semantic-version
order, so a fixed later release can be installed while the advisory stays in
place. A version that is not a semantic version is always blocked. Uninstalling
remains available.

When the catalogs and the revocation feed carry several `critical` entries for
one extension, the widest one applies: an entry without `maxVersion` wins over
any entry with one, and otherwise the highest `maxVersion` wins. A later source
can add a denial but never narrow one.

Only the revocation feed acts on a copy that is already installed. A catalog's
own `removed` or `critical` block, the default catalog's included, only stops
installs and updates; the **Installed** tab shows the block on an installed copy
and asks for a confirmation before a disabled copy is enabled. The feed never
uninstalls anything and never deletes data:

| Feed entry for an installed extension            | What happens                                                                                                                                                                                                   |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `critical`, covering the installed version       | A critical item **Security advisory for …** appears under attention on the admin overview, with the reason and the affected versions, and the extension is disabled. Its data, settings and repositories stay. |
| `critical`, with `maxVersion` below your version | Nothing. An earlier item is cleared.                                                                                                                                                                           |
| `removed`                                        | A warning item **… was withdrawn from the catalogue**. The extension keeps running; it can no longer be updated from the catalog.                                                                              |

The instance reads the feed once a day, at a time that varies between
instances, and applies what it last read at every start. Two settings under
**Admin → Settings** control this:

- **Disable an installed extension on a critical advisory**
  (`extensions.remoteDisable`, default on). Turned off, a critical advisory
  only raises the attention item, which then says that the extension keeps
  running until you disable, update or uninstall it.
- **Check the extension revocation list daily** (`extensions.revocationCheck`,
  default on). Turned off, the instance makes no scheduled request; it still
  reads the feed when you preview, install or update an extension and, at most
  once an hour, while the store is open, and it still applies its stored copy.

An extension disabled by an advisory stays disabled until you act:

- **Update** it to a version the advisory does not cover. The update enables it
  and clears the item; no acknowledgement is needed.
- **Enable** it despite the advisory. The dialog shows the advisory, and you
  confirm that you have read it (`ext enable <id> --acknowledge-advisory <key>`
  on the CLI). The acknowledgement is recorded in the audit log and covers
  exactly that advisory: the item becomes a warning, and the extension is not
  disabled for it again.
- **Uninstall** it.

An acknowledgement stops counting when the maintainers change the advisory: a
new reason text or a different `maxVersion` (for example a bound that is raised
or dropped to cover more versions) makes it a new advisory. The extension is
then disabled again and the new advisory has to be acknowledged anew.

The copy of the feed is kept in the database and never expires:

- **The feed cannot be reached, or answers with something this host cannot
  read** (an error page, another `schemaVersion`, a malformed entry): every
  denial of the last readable copy stays in force, also after a restart and
  without Redis. Browse shows when the list was last read, on the page and on
  every entry that is not revoked, so "could not check" never reads as "clean".
  A readable answer replaces the copy whole, which is how a revocation is
  lifted; an empty list is a readable answer.
- **The feed has never been read and cannot be reached** (a new installation
  without network access to `raw.githubusercontent.com`): no revocation is
  known, and installs and updates are not refused for that reason. Browse says
  that the revocation list has never been read. Only the catalogs' own blocks
  deny in this state.
- **The stored copy itself cannot be read** (a database fault): enabling an
  extension is refused (409 `EXTENSION_REVOCATION_UNVERIFIED`) until the stored
  copy can be read again, because enable reads only the stored copy and it may
  hold denials. When the feed also cannot be reached, installs, updates and
  previews are refused with `EXTENSION_REVOCATION_UNVERIFIED` until one of the
  two can be read.

A reason is shown at most 500 characters long and without control characters;
which advisory an acknowledgement belongs to is always decided from the feed's
own text.

### Requests the store makes

| Request                                      | Address                                                                                                                                     | When                                                                                                                                                                                                                                | Turn off                                                                                                  |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Revocation feed                              | `https://raw.githubusercontent.com/openmapx/community-extensions/main/revocations.json`, or `EXTENSION_REVOCATION_URL`                      | Once a day at a varying time, also while the feed cannot be reached; when an extension is previewed, installed or updated; at most once an hour while the store is open                                                             | The daily read: setting `extensions.revocationCheck`. The others happen only on an administrator's action |
| Default catalogue                            | Latest: `…/community-extensions/main/catalog.json`. Pinned: the same file at the commit recorded in the release. Or `EXTENSION_CATALOG_URL` | When an administrator opens the store, previews, installs or updates, and the cached copy is older than 24 hours (one hour after a read that fell back or failed; every time without Redis); on "Refresh catalog". Never on a timer | Setting `extensions.catalogSource` = `pinned` avoids the moving address, not the request                  |
| Other catalogue sources, extension manifests | The addresses the administrator added, and the manifest addresses catalogue entries name                                                    | With the catalogue; at preview, install and update                                                                                                                                                                                  | Remove the source                                                                                         |

The requests carry the `User-Agent` of administrative fetches and no instance
identifier, and GitHub sees the instance's IP address.

### Publishing a revocation

The revocation feed is `revocations.json` on the `main` branch of the
`community-extensions` repository, read from
`https://raw.githubusercontent.com/openmapx/community-extensions/main/revocations.json`.
Set `EXTENSION_REVOCATION_URL` to read a different feed. It is deny-only: it can
block an extension and disable an installed copy, but never add an extension,
change a manifest, raise trust, uninstall anything or delete data. It takes
effect without a release: installs and updates read it at once, once GitHub
serves the new file, which can take a few minutes, and installed copies are
checked against it within a day
(see [Revocations and installed extensions](#revocations-and-installed-extensions)).
The feed is on the `main` branch in both catalogue source modes, so whoever can
write that branch can add denials and also drop earlier ones.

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
- To lift a revocation, delete its entry. The feed carries no expiry, and neither
  does the copy an installation keeps.
- An advisory is identified by its `id`, `maxVersion` and `reason` together.
  Editing the reason, even to fix a typo, or changing the bound makes it a new
  advisory: installations where an administrator acknowledged the old one and
  enabled the extension again disable it once more.
- A feed with `schemaVersion` and no lists is a readable, empty feed and lifts
  every revocation.

The feed is deny-only and its format evolves additively: readers ignore unknown
keys, `schemaVersion` stays `1`, and an incompatible successor needs a new URL.

Revoke by merging a change to `revocations.json`, not by editing the catalog: a
catalog's own `removed` or `critical` block stops installs and updates only,
never an installed copy, and installations that pin the catalogue read it at
the commit of their release.

:::note[An extension-managed service repo is pinned]
Service repos installed as part of an extension are pinned and marked
managed-by-extension. Update them through the extension (which re-pins every part
together). A manual refresh of a managed repository is refused.
:::

## Safe mode and recovery

Use safe mode when installed code prevents normal operation. Set
`OPENMAPX_SAFE_MODE=1` or run `openmapx control safe-mode on`: the API starts
without installed integrations and the web app without installed UI; built-ins
load. After three unclean exits in ten minutes, counted only for boots that
started loading installed code, the next boot enters safe mode automatically.
The `safe-mode` attention item explains why and names the integration when
known. A watchdog also exits the process if its event loop remains blocked.

The attention item's action leaves safe mode through
`POST /api/admin/safe-mode/leave`; it returns 409 while the environment variable
forces safe mode. `openmapx control safe-mode off` is the host alternative.
`openmapx extensions disable <id>` queues a disable job; with `--offline` it
works without the API and requires PostGIS. See [Safe mode and recovery](./safe-mode.md)
for the complete repair sequence.

## Extension data

An integration's scheduled tasks appear in Activity separately from admin jobs.
Its own tables live in `ext_<id>`, with hyphens replaced by underscores, and
are included in whole-database backups. Service volumes need `backup: true`.
See [Backup and restore](./backup-and-restore.md).

Person-owned rows should reference the platform user table with cascade
deletion. Data that cannot cascade uses the integration's export/erase handler:
unreachable erasures are recorded as pending and replayed when it next loads.
Keep-data uninstall is refused while erasures are pending, but erasures arriving
after uninstall are not replayed; kept data must cascade or be removed. Exports
ask loaded handlers and list the extensions they could not ask.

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
   pnpm openmapx extensions preview openconditions --session-file "$SESSION"
   # After reviewing the preview, wait for its preview rate-limit window if needed:
   pnpm openmapx extensions install openconditions --confirmation <fingerprint> --set <key>=<value> --set-file <secretKey>=<path> --session-file "$SESSION"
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
