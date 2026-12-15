---
impacts: [breaking, migration, security, operator-action]
---

## What changes

### For operators

**Extensions have a state.** An installed extension is enabled or disabled.
**Disable** stops it and keeps it installed: its integrations are left out and
its service containers are removed, while its data, settings and repositories
stay. **Enable** starts it again and waits until its services are healthy.
Both run on the host. Updating a
disabled extension enables it.

**Uninstall asks what happens to the data.** There is no default. "Keep data"
keeps the extension's volumes, settings, generated secrets, stored
configuration, database roles and schemas, and the names it claimed, for a
later install of the same id. "Remove data" deletes all of them and cannot be
undone; backups made earlier and the audit trail stay. Keeping is refused while
erasure requests for the extension's data have not been carried out. Data an
uninstall kept is listed under **Data kept from uninstalled extensions** and
can be purged later on the host. A removal that is refused (a database role a backup
is using, a kept `openmapx__previous` database, a volume or network still in
use) leaves what it could not delete listed as kept data and says what to do.

**The settings of an installed extension** open from its row under
**Installed**.

**One change of an extension at a time.** While an install, update, enable,
disable, uninstall or data removal of an extension is queued or running,
another change of the same extension is refused.

**A critical advisory requires operator action.** The daily revocation check raises a critical notice for affected versions. The feed never stops a running copy. The operator can disable it, remove it or update to a safe version. The host refuses affected versions on install, update and enable, even if an administrator previously acknowledged the advisory. A withdrawal alone blocks installation and updates but allows an existing copy to run.

The database keeps the last readable feed across outages. On an instance without a successful first read, only catalog denials apply. If the stored copy is unreadable and the feed cannot be reached, preview, install, update and enable are refused. The `extensions.revocationCheck` setting controls daily downloads. Browsing and operator commands can still refresh the feed.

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
unknown. The update is not blocked. Afterwards the new release leaves the code
of those extensions unloaded and lists each under attention; their services
keep running and nothing is deleted. Disable them with `openmapx ext disable
<id>` on the host, then update or uninstall them. If `OPENMAPX_ENABLED_SERVICES` in `infra/docker/.env` names a
service the new release cannot run, every configuration change is refused
until you remove it from the variable and run `pnpm openmapx compose up`; an
attention item says so.

### For users of the host CLI

- Use `openmapx ext preview` to review each install or update. Supply the reviewed confirmation for both.
- Use `openmapx ext disable <id>` or `openmapx ext enable <id>` to change the state. If the API cannot start, see [Safe mode](../docs/docs/administration/safe-mode.md).
- Choose exactly one of `--keep-data` and `--remove-data` with `openmapx ext remove <id>`. Use `openmapx ext purge <id>` to delete retained data later. Destructive changes require confirmation.
- Check **Admin → Activity** for the outcome, especially after a lost connection. No command retries a change automatically.

### For extension authors and catalog maintainers

- A manifest that is to be listed as verified must give every service a `ref`
  that is a full 40-character commit. A tag or a branch is refused at install.
- A catalog entry may set `"prerelease": true` and a `changelog` HTTPS link. A
  catalog may list one stable and one pre-release entry per id; further entries
  for the id are ignored.
- A verified entry needs a higher `version` for hosts to offer it as an update.
- The extension id `retained` is reserved, beside the earlier ones.
- In the revocation feed, an advisory is identified by its `id`, `maxVersion`
  and `reason` together. Editing the reason or the bound makes it a new advisory. `reason` is shown at most
  500 characters long, without control characters.
- `@openmapx/extension-contracts` exports `incompatibleRequirements` and
  `HOST_PLATFORM_VERSIONS` (see its changeset).

### For API client maintainers

- Read retained data with `GET /api/admin/extensions/retained`. Run extension package changes on the host.
- `GET /api/admin/extensions/catalog` has new required response fields:
  `catalogSource { mode, read }`, `revocationCheckedAt`,
  `revocationCheckEnabled`, and per entry `prerelease`, `prereleaseAvailable`,
  `showPrereleases` and `changelog`. The entry detail gains a required
  `prereleaseAvailable`.
- `GET /api/admin/extensions/installed` has new required fields per extension:
  `enabled`, `disabledReason`, `advisoryKey`,
  `pendingErasures`, `showPrereleases`, `prereleaseAvailable`, `changelog` and
  `hasSettings`. `hasUpdate` is `true` only for a higher semantic version.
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

- Install beta from scratch with an empty database and new instance storage. Pre-beta installations cannot be upgraded or migrated.
- Configure any additional catalogs under **Admin → Extensions → Sources** on the new installation.
- Decide whether `extensions.catalogSource` stays `latest`. Set it to `pinned`
  (on the default catalog's row under **Sources**) if the offered verified
  entries should change only with an OpenMapX release.
- Change scripts that used the retired routes to call the [host commands](../docs/docs/administration/community-extensions.md#use-the-cli).
- Do not plan on OpenConditions 0.8.2 from the catalog; wait for a release that
  pins its services to commits.
- Known limitation: after a rollback to an earlier release that leaves this
  release's audit rows in the database, the earlier release's audit log can
  fail to load, because it does not know the four new actions. Restoring the
  backup taken before the update avoids it.
