---
impacts: [breaking, migration, security, operator-action]
---

## What changes

### For operators

**Extensions have a state.** An installed extension is enabled or disabled.
**Disable** stops it and keeps it installed: its integrations are left out and
its service containers are removed, while its data, settings and repositories
stay. **Enable** starts it again and waits until its services are healthy.
Both are under **Admin → Extensions → Installed** and in the CLI. Updating a
disabled extension enables it.

**Uninstall asks what happens to the data.** There is no default. "Keep data"
keeps the extension's volumes, settings, generated secrets, stored
configuration, database roles and schemas, and the names it claimed, for a
later install of the same id. "Remove data" deletes all of them and cannot be
undone; backups made earlier and the audit trail stay. Keeping is refused while
erasure requests for the extension's data have not been carried out. Data an
uninstall kept is listed under **Data kept from uninstalled extensions** and
can be removed there later. A removal that is refused (a database role a backup
is using, a kept `openmapx__previous` database, a volume or network still in
use) leaves what it could not delete listed as kept data and says what to do.

**The settings of an installed extension** open from its row under
**Installed**.

**One change of an extension at a time.** While an install, update, enable,
disable, uninstall or data removal of an extension is queued or running,
another change of the same extension is refused.

**A critical revocation now disables an installed extension.** The instance
reads the revocation feed once a day and applies it to what is installed. An
installed extension whose version a `critical` entry covers gets a critical
item under attention and is disabled. Nothing is uninstalled and no data is
deleted. An administrator can read the advisory and enable the extension again;
that acknowledgement covers exactly that advisory, and a changed reason or
bound disables the extension once more. An extension listed as `removed` only
gets a warning item. A catalog's own `removed` or `critical` block still only
stops installs and updates; the **Installed** tab shows it on an installed copy
and asks for a confirmation before a disabled copy is enabled. Two new settings
under **Admin → Settings**:
`extensions.remoteDisable` (default on; off means the advisory is only
reported) and `extensions.revocationCheck` (default on; off means no daily
request).

**The copy of the revocation feed is kept in the database and never expires.**
Earlier it was kept in Redis for 30 days, and not at all without Redis. While
the feed cannot be read, every earlier denial stays in force and the store says
since when. On an instance that has never read the feed and cannot reach it, no
revocation is known and installs are not refused for that reason; the store
says so. When the stored copy itself cannot be read and the feed cannot be
reached, installs, updates and previews are refused
(`EXTENSION_REVOCATION_UNVERIFIED`); enabling an extension is refused
(409 `EXTENSION_REVOCATION_UNVERIFIED`) whenever the stored copy cannot
be read.

**The default catalog is read from the catalog repository's `main` branch.**
Earlier each release read the catalog at one recorded commit. The new setting
`extensions.catalogSource` chooses: `latest` (the default) reads `main` and
falls back to the recorded commit when `main` cannot be used; `pinned` reads
the recorded commit only. With `latest`, a reviewed entry reaches installations
without an OpenMapX release, and whoever can write the `main` branch of the
catalog repository decides which entries are offered as verified. The
revocation feed is on the same branch in both modes. `EXTENSION_CATALOG_URL`
replaces both addresses and has no fallback.

**What makes an entry verified changed.** An entry is verified when it is in
the default catalog and pins its manifest by SHA-256; the address the catalog
is read from no longer matters. A verified manifest must pin every service to a
full 40-character commit, and the host refuses one that does not, also when the
commit the operations agent fetched differs from the pinned one. A hash
mismatch is still a refusal, not a lower tier.

**OpenConditions 0.8.2 can no longer be installed as verified.** Its manifest
does not pin its service repository to a commit, so this release refuses it.
A later OpenConditions release whose manifest pins its services to commits is
needed.

**Catalog sources you added are stored in the database** and are part of
database backups. Sources stored by an earlier build in Redis are not read.

**"Update available" compares versions.** An update is offered when the
catalog's version is higher by semantic-version order. A catalog entry pinned
anew at the same version offers no update. Pre-release versions are offered per
extension, only after you turn **Show pre-releases** on for it.

**Upgrading with an extension the new release cannot run.** The update check
lists the installed extensions the checked release cannot run. For a channel
build, which publishes no protocol numbers, it reports their compatibility as
unknown. The update is not blocked. Afterwards the new release disables those
extensions and lists each under attention; nothing is deleted. Update or
uninstall them. If `OPENMAPX_ENABLED_SERVICES` in `infra/docker/.env` names a
service the new release cannot run, every configuration change is refused
until you remove it from the variable and run `pnpm openmapx compose up`; an
attention item says so.

### For users of the host CLI

- New: `openmapx extensions enable <id> [--acknowledge-advisory <key>]`,
  `extensions disable <id>` (through the API; `--offline` is unchanged),
  `extensions purge <id>`, `extensions retained` (lists kept data) and
  `extensions prereleases <id> <on|off>`.
- Changed: `extensions remove <id>` requires exactly one of `--keep-data` and
  `--remove-data`. `--remove-data` and `purge` ask for a typed `y` or `--yes`.
  A script that ran `ext remove <id>` now exits 1 without a request.
- `install`, `update`, `remove`, `enable`, `disable` and `purge` wait once
  for a 429's `Retry-After` (at most 60 seconds) and try once more.
- `extensions list` shows each extension's state (including advisory states),
  `extensions browse` shows revoked entries and stale revocation data, and
  `system update` prints the extensions the release cannot run.

### For extension authors and catalog maintainers

- A manifest that is to be listed as verified must give every service a `ref`
  that is a full 40-character commit. A tag or a branch is refused at install.
- A catalog entry may set `"prerelease": true` and a `changelog` HTTPS link. A
  catalog may list one stable and one pre-release entry per id; further entries
  for the id are ignored.
- A verified entry needs a higher `version` for hosts to offer it as an update.
- The extension id `retained` is reserved, beside the earlier ones.
- In the revocation feed, an advisory is identified by its `id`, `maxVersion`
  and `reason` together. Editing the reason or the bound makes it a new
  advisory, which disables acknowledged copies again. `reason` is shown at most
  500 characters long, without control characters.
- `@openmapx/extension-contracts` exports `incompatibleRequirements` and
  `HOST_PLATFORM_VERSIONS` (see its changeset).

### For API client maintainers

- `DELETE /api/admin/extensions/:id` requires the body
  `{ "data": "keep" | "remove" }`; a request without it is answered 400. It can
  answer 404 (not installed) and 409 (pending erasures, a job pending recovery,
  or another job of the extension).
- New operations: `POST /api/admin/extensions/:id/enable` (optional body
  `{ acknowledgeAdvisory }`), `POST …/:id/disable`, `POST …/:id/purge`,
  `GET /api/admin/extensions/retained` and `PUT …/:id/prereleases`.
- `GET /api/admin/extensions/catalog` has new required response fields:
  `catalogSource { mode, read }`, `revocationCheckedAt`,
  `revocationCheckEnabled`, and per entry `prerelease`, `prereleaseAvailable`,
  `showPrereleases` and `changelog`. The entry detail gains a required
  `prereleaseAvailable`.
- `GET /api/admin/extensions/installed` has new required fields per extension:
  `enabled`, `disabledReason`, `advisoryKey`, `advisoryAcknowledged`,
  `pendingErasures`, `showPrereleases`, `prereleaseAvailable`, `changelog` and
  `hasSettings`. `hasUpdate` is `true` only for a higher semantic version.
- `POST …/install` and `POST …/:id/update` can answer 409.
- New refusal codes: `EXTENSION_NOT_INSTALLED`, `EXTENSION_NOT_RETAINED`,
  `EXTENSION_ALREADY_ENABLED`, `EXTENSION_ALREADY_DISABLED`,
  `EXTENSION_INSTALLED`, `EXTENSION_RECOVERY_PENDING`, `EXTENSION_JOB_ACTIVE`,
  `EXTENSION_REVOCATION_UNVERIFIED`, `EXTENSION_ADVISORY_UNACKNOWLEDGED`,
  `EXTENSION_ERASURES_PENDING` and `EXTENSION_CATALOG_UNAVAILABLE`. An enable
  under an advisory answers 409 with required `code`
  (`EXTENSION_ADVISORY_UNACKNOWLEDGED`) and
  `advisory { key, reason, maxVersion }`; a keep-data remove while erasures
  are pending answers 409 with required `code` (`EXTENSION_ERASURES_PENDING`)
  and `pendingErasures`.
- The audit log gains the actions `extension.enable`, `extension.disable`,
  `extension.purge` and `extension.prereleases.set`; the remove entry records
  the data choice.
- `GET /api/admin/system` may carry `release.availableExtensionProtocols` and
  `release.availableIncompatibleExtensions` for a checked release.

### Inside the platform

- The database baseline is regenerated: the audit action check gains the four
  actions above. There is no incremental migration.
- The Redis keys `extstore:extra_sources` and `extstore:revocations` are no
  longer read or written.
- The compiled-in `DEFAULT_EXTENSION_CATALOG_COMMIT` is gone; the recorded
  commit is `PINNED_CATALOG_COMMIT`.
- Operations agent contract: the result of `communityServices.inspect` gains
  `incompatible`, `release.inspect` and `system.inspect` may carry the two
  extension-compatibility fields, and `service.remove` is accepted for a
  service the release has set aside. The API and the CLI ignore keys they do
  not know in an agent's answers and read a refusal by its class, so this
  release keeps working beside a newer agent during a rollback.

## Who is affected

Every installation that uses community extensions. Scripts and API clients
that uninstall extensions or read the catalog or installed lists. Authors of
extensions listed as verified, and maintainers of the catalog repository and
of other catalogs.

## Required action

- Development databases created from the earlier baseline must be recreated:
  drop the local database and apply the migrations again. No released
  installation exists.
- Add the catalog sources you had added under **Admin → Extensions → Sources**
  again; they are no longer read from Redis.
- Decide whether `extensions.catalogSource` stays `latest`. Set it to `pinned`
  (on the default catalog's row under **Sources**) if the offered verified
  entries should change only with an OpenMapX release.
- Decide whether `extensions.remoteDisable` stays on. Turn it off if a
  revocation must never stop a running extension on its own; you are then only
  notified.
- Change scripts that uninstall extensions to pass the data choice: a flag for
  `ext remove <id>`, the body for `DELETE /api/admin/extensions/:id`.
- Do not plan on OpenConditions 0.8.2 from the catalog; wait for a release that
  pins its services to commits.
- Known limitation: after a rollback to an earlier release that leaves this
  release's audit rows in the database, the earlier release's audit log can
  fail to load, because it does not know the four new actions. Restoring the
  backup taken before the update avoids it.
