---
title: Install and manage extensions
description: Review third-party access, install OpenConditions or a standalone integration, handle security advisories and recover failed changes.
---

# Install and manage extensions

Browse the catalogue, check installed versions and change settings under **Admin → Extensions**. The host operator reviews and installs extension packages and decides when to update, disable, enable or remove them and delete retained data. To configure a feature already available on your instance, start with [Integrations](./integrations-administration.md).

:::warning[Install only code you trust]

Backend code runs in the OpenMapX API process with access to instance credentials, the database and users' data. Browser code runs with the visitor's session and page access, including an administrator's, in the web app and mobile web view. Neither runs in a sandbox. Review the publisher, source and exact release before approving an installation.

:::

## Install from the catalogue {/* #browsing-and-installing */}

1. Open **Admin → Extensions → Browse**. Check the ID, version, compatibility, [trust tier](#trust-tiers) and last successful [revocation check](#revocations-and-installed-extensions).
2. On the host, run `openmapx ext preview <id>`. For a direct install, replace the ID with a public HTTPS URL for `extension.json` in both the preview and install commands. Omit credentials, queries and fragments. Direct installs always have community trust.
3. Check which integrations run server or browser code. For each service, check the repository commit, image digest, [access](#service-security-rating), exposed ports and bind addresses. Verify what data each component sends outside your instance and which components receive each secret. Resolve any problems before proceeding.
4. Run `openmapx ext install <id> --confirmation <fingerprint>` with the fingerprint from that review. Supply required settings as shown in the [CLI example](#use-the-cli). OpenMapX creates generated secrets for you. If the review changes, inspect it again.
5. Follow the queued job in **Admin → Activity**. Wait for success, then check **Extensions → Installed**, **Integrations** for loaded providers and **System → Services** for running containers. Test the feature in the app. Optional services can still be off and provider credentials missing.

### Trust tiers

**Built-in** components ship with OpenMapX. **Verified** entries come from the default catalogue, which pins an exact manifest ID, version, URL and SHA-256 digest. The host checks these, full service commit pins and integration archive digests. A mismatch blocks installation. **Community** includes unpinned entries, added catalogues and direct manifest URLs.

Verification relies on the catalogue maintainers reviewing the exact source, bundles, images, access, outbound requests and data licensing for that version. The host can verify file identity but cannot assess the quality of that review. Both tiers use the same container restrictions.

### Evaluate service access {/* #service-security-rating */}

The service rating (1–8) describes declared access. Read the factors even for a high score. It cannot evaluate executable code. An integration that runs inside the API or page gets no container rating.

- Check all host ports, including IPv6 addresses. Treat host networking, privileged execution, host directories, devices, GPUs, extra Linux capabilities and logging drivers as sensitive. Host networking can also make a service appear to come from a trusted proxy.
- Review database roles, schemas and network peers. Services with `reachable-by-platform` share a network with the API, data-manager and other granted services. A `platform-service` grant can put several extensions on the same network. Require authentication between them.
- Check requested memory and available network addresses. Community containers drop Linux capabilities by default, require a memory limit and have a 512-process/thread limit. These limits cannot guarantee the host has enough capacity. See [grants and networks](../developer/service-manifest.md#grants-and-networks).

### What happens on install

OpenMapX reserves component names, provisions requested database roles, stores approved settings, starts required services and waits for them before loading integrations. Optional services remain stopped. Services with a health check must pass it. Others must run unchanged for 30 seconds. The wait can take up to 15 minutes.

The API reads the installation records from a read-only mount each time it loads integrations. It checks files against their recorded digests as it reads them. If the records directory is missing or unreadable, built-in integrations remain available and installed integrations are skipped. Avoid editing managed repositories, manifests or bundles on disk. A changed service manifest can prevent the operations agent from starting. Check **System → Health** and the API and agent logs. If a repair finished after API startup, reload integrations so the API reads the restored records. Preserve recovery state and restore the matching installation or reinstall from a trusted source if files are still missing or damaged.

## Add OpenConditions {/* #example-openconditions */}

[OpenConditions](https://github.com/OpenConditions/openconditions) adds road events, traffic flow and other local observations, plus community reports. Availability varies by region, configured feeds and [data-use permissions](./integrations-administration.md#data-use-policy).

### Installing OpenConditions

1. Run `openmapx ext preview openconditions` on the host. Review the server and browser code, database grants, networks and any credentials shared between components.
2. Set `instanceId` to a stable identifier for this installation. **Keep it unchanged once recorded.** OpenMapX provisions shared secrets and database access. Leave those values under extension management.
3. Follow the [CLI example](#use-the-cli), then check **Admin → Activity** for success. Expect `openconditions-ingest` and `openconditions-contributions-api` to start and the `openconditions` and `crowd-reports` integrations to load.
4. Open **Admin → System → Services → openconditions-ingest**. Configure any keys required by your chosen feeds and apply the changes. Check the service logs and look for a known observation in the feed's coverage. Verify [OSM query access](../guides/osm-data-queries.md#openconditions) if a feed needs map data.
5. Enable heavy ingestion or federation only if you intend to run those optional services. For traffic-flow tiles also configure [Martin](../guides/map-tiles.md#martin-overlays). Without a flow tile provider, Martin can be healthy while the layer stays empty.

When an extension adds or removes a road conditions feed, OpenMapX queues **Apply service configuration** for Data Manager if it is enabled. Check this separate job in **Admin → Activity**. If it fails or OpenMapX could not queue it, finish any pending host update, then open **Admin → System → Services → Data Manager**. Choose **Apply changes** if Data Manager is running. If it is stopped and you want to run it, choose **Start**.

Consult the [OpenConditions repository](https://github.com/OpenConditions/openconditions) for feed selection, licensing, regional graph coverage, reporting and federation.

## Standalone integrations

For a single integration without `extension.json`, use the host CLI. **Admin → Extensions → Local integrations** lists recorded installations and directories with missing or conflicting records. A directory alone does not let the API load code.

Review the archive and its source before installing it. A backend integration runs inside the API and can access instance data and credentials. Web code runs in visitors' browsers. Verify the SHA-256 against a value you trust. A checksum identifies the archive but cannot establish who published it.

Check that the operations agent is running and healthy. Replace `<artifact>` with the local path or a direct HTTPS URL without credentials, a query string or a fragment. Replace `<sha256>` with the 64 hexadecimal digits of the reviewed archive’s SHA-256.

```bash
openmapx integrations install <artifact> --artifact --sha256 <sha256>
openmapx services restart api
```

The archive and extracted files are each limited to 200 MiB. Links, unsafe paths, unbundled backend source and incompatible protocols are refused. Check **Local integrations** for the installation and **Integrations** for its load status. If the command loses its response, check **Local integrations** and the host audit at `infra/docker/state/ops-agent/control-audit.jsonl` before trying again.

To remove a standalone integration, verify its ID in **Local integrations**, then run the following commands. For code owned by an extension, [manage the extension](#uninstalling-and-what-happens-to-the-data) instead.

```bash
openmapx integrations remove <id>
openmapx services restart api
```

## Update or change settings {/* #updating-uninstalling-and-the-kill-switch */}

On **Installed**, open **Settings** to edit extension-managed values. The individual service and integration forms identify settings owned by the extension. Update the bundle as a unit.

Check **Installed** for a newer compatible version. **Show pre-releases** opts in for that extension. On the host, run `openmapx ext preview <id>` and check the new code, access, ports and secret recipients. Run `openmapx ext update <id> --confirmation <fingerprint>`. Every update needs confirmation, even when permissions stay the same. Before it queues the update, the command creates a backup named `pre-extension-update-<id>-<time>` of the OpenMapX database and the extension's backup-enabled service volumes. If the backup fails, nothing is queued. [Preserve host recovery state separately](./backup-and-restore.md).

Updating a disabled extension enables it on success. A changed publisher or trust tier blocks the update even after confirmation. The publisher is the original catalogue URL or, for a direct installation, the full manifest URL. The default catalogue retains its identity when switching between latest and pinned. An override has its own identity.

If the publisher removed a component, uninstall before installing the replacement. To change publishers, you must remove the old data too. Check backups and the implications below first.

### Disabling and enabling

Run `openmapx ext disable <id>` on the host. This keeps the files, approvals, settings and data. It unloads integrations and removes service containers. Check the job and actual running state. If reload failed, old code may still serve requests. When a disabled extension's services are still selected or running, for example after an offline disable, **Needs attention** says so. Run `openmapx ext disable <id>` again to finish.

Admin refuses to start, restart or apply changes to a disabled extension’s services, even when they remain selected. This includes starting another service that depends on them. You can still stop a running service from Admin.

Host commands such as `openmapx compose up` can start selected services again. Remove dependent services named on the admin overview from [service selection](../install/managing-services.md) so they cannot restart a disabled service. If `OPENMAPX_ENABLED_SERVICES` controls selection, remove affected services and dependent roots there and run `openmapx compose up` to apply it to the agent.

Run `openmapx ext enable <id>` after addressing any [critical advisory](#revocations-and-installed-extensions). This starts the required services again and loads the integrations unless safe mode defers loading. Failed startup leaves the extension disabled. Resolve version incompatibilities by updating or uninstalling it.

### Extensions this version cannot run {/* #extensions-this-version-cannot-run */}

At startup and every five minutes until a check completes, the API compares each installed extension with what this OpenMapX version supports. If it cannot run an enabled extension, the API leaves the extension's integrations unloaded and raises a critical item under **Needs attention**. When the extension's own `extension.json` needs a newer version, its integrations are not loaded from the first start on. The extension's services keep running. Run `openmapx ext disable <id>` on the host, then update or uninstall the extension. The API never disables an extension itself.

### Uninstall and remove data {/* #uninstalling-and-what-happens-to-the-data */}

On the host, choose what happens to storage when you remove the extension’s containers, networks, repositories and integrations.

- `openmapx ext remove <id> --keep-data` retains volumes, settings, credentials, database roles and schemas, and reserved names. Reinstall with the same ID, publisher and trust tier. If erasure requests remain pending, enable a safe version to process them or remove the data.
- `openmapx ext remove <id> --remove-data` irreversibly deletes those resources, including recorded anonymous volumes.
- To delete retained data later, check the extension ID under **Installed** and run `openmapx ext purge <id>`. Review detached, unrecorded volumes separately.

For either destructive choice, confirm at the prompt. Only pass `--yes` after verifying the extension ID and the data you will lose.

Neither choice deletes old backups, audit records or Activity jobs. Exports can omit unavailable extension handlers. Erasures received while disabled can run on reactivation. Requests received after uninstall cannot rely on that replay. Check retained data separately.

A partial removal leaves the remaining data listed. Wait for active database sessions or backups to finish. Check other containers using the network or volume. If a database role still owns objects in a retained restore database, follow the [restore procedure](./backup-and-restore.md) before retiring that database. Retry removal only after resolving the cause.

## Recover a failed change {/* #preview-admission-and-failures */}

Open **Admin → Activity** and inspect the original job. Admin can show progress but cannot cancel a host extension change or a local safety disable. A timeout or lost connection leaves the outcome uncertain. A job ID confirms only that OpenMapX accepted the request. Avoid submitting it again while a job is active.

| Symptom                      | Action                                                                                                                                             |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Review expired or changed    | Fetch a fresh review and check the new version, access, settings and port bindings.                                                                |
| API unavailable              | Check that the selected instance is running its current API container. Follow [safe mode](./safe-mode.md) if extension code prevents startup.      |
| Image pull failed            | Check DNS, registry availability and limits. Community images must be publicly accessible. The agent withholds host registry credentials.          |
| Service never became healthy | Inspect the service logs, memory, required settings, data preparation and dependency health.                                                       |
| Pending recovery             | Read which rollback steps failed. Fix those conditions and use **Retry recovery** after automatic retries finish. Check for services left stopped. |

Failed installs and updates attempt rollback. If undoing the change fails, the job retains ownership and retries after 2, 10 and 30 minutes. It cannot be cancelled. Until recovery finishes, you cannot install or update any extension or make other lifecycle changes to the affected extension. If the selection names a service that disappeared, restore it or correct the selection before retrying.

Rollback leaves a service stopped if the host operator deselected it or disabled an extension it needs. **Retry recovery** respects those decisions. Check **Admin → Activity** for the services left stopped and any volumes kept.

If installed code prevents startup, follow [Safe mode and recovery](./safe-mode.md). Safe mode skips extension code in the API but leaves service containers running. Offline disable requires a running PostGIS service.

## Use the CLI

Run the commands as the instance owner with the API container running. The CLI starts a local process in that container to check the review and queue the change. The API worker runs the job. No administrator session is needed for review, installation, updates, enabling, disabling, removal or purging.

```bash
export OPENMAPX_ROOT_DIR=/srv/openmapx
openmapx ext preview openconditions
```

Read the full review, then set `FINGERPRINT` to the value shown after **Confirmation**. Replace the sample instance ID before running the command.

```bash
openmapx ext install openconditions \
  --confirmation "${FINGERPRINT:?Set the reviewed fingerprint}" \
  --set instanceId=example-maps
```

Use `--set-file key=path` or `--set-file key=-` for secrets. Command-line values can appear in process lists and shell history. Keep secret files in a private directory and remove temporary copies when finished. See the [CLI reference](../developer/cli-reference.md#extensions) for commands that still need an administrator session.

## Catalogue sources and privacy {/* #where-the-default-catalog-is-read-from */}

In **Extensions → Sources**, **Latest (main branch)** reads the default catalogue's `main` branch. Its maintainers decide which entries can be verified. If that read fails the store tries the commit recorded in the release. **Pinned (as released with this version)** uses that commit directly. `EXTENSION_CATALOG_URL` replaces both addresses with one trusted source and no fallback.

Add custom HTTPS catalogue URLs without credentials, queries or fragments. They are stored in the database. A source outage can leave a partial list. **Installed** still works even when update availability is unknown. Use **Refresh catalogue** to bypass the normal 24-hour cache. A failed or fallback read shortens caching to one hour. Without Valkey, browsing fetches each time and explicit refresh is unavailable.

By default, catalogue and revocation requests go to `raw.githubusercontent.com`. Browsing, previewing and installing can also contact configured sources, manifest hosts and repositories. Hosts see the server address and user agent. Pinning the catalogue still requires network access and leaves the revocation feed on `main`.

<details>
<summary>Host a custom catalogue</summary>

Serve a JSON document over HTTPS. Replace the sample entry with your extension ID, name and manifest URL.

```json
{
  "schemaVersion": 1,
  "extensions": [
    { "id": "sample", "name": "Example", "manifest": "https://example.org/extension.json" }
  ],
  "removed": [],
  "critical": []
}
```

The first source listing an ID takes precedence. It can list one stable release and one newer entry with `"prerelease": true`. A beta version string alone leaves the entry visible as a stable release. Add `summary`, `author`, `tags` and `categories` for search and an HTTPS `changelog` for release notes. The `removed` and `critical` arrays use the [revocation format](#publishing-a-revocation).

</details>

### Revocations and installed extensions

Check **Installed** for critical advisories from the catalogue and the revocation feed. A critical advisory in the feed also raises a warning under **Needs attention**. **Running copies keep running until the operator acts.** Check the affected version and run `openmapx ext disable <id>` or update to a safe version. Verify that services stopped and the affected code unloaded. If the API cannot reload, follow [Safe mode and recovery](./safe-mode.md).

Critical entries in the catalogue or revocation feed block installing, updating to or enabling the affected versions. There is no acknowledgement override. A withdrawal blocks installs and updates and warns about installed copies. Withdrawal alone does not block enabling. Local checks still exclude incompatible code and refuse files that fail integrity checks.

`extensions.revocationCheck` enables daily requests by default. To change it, send a boolean under that key to `PATCH /api/admin/settings` with an [administrator session](../developer/using-the-api.md). Check the returned value. Even without daily checks, browsing can refresh the feed hourly. Preview, install, update and enable also check the feed. OpenMapX checks the stored list for notices at startup and every five minutes.

If the feed is unreachable or malformed, the last readable denials remain in force across restarts. On a new installation with no successful read, only catalogue denials apply. Check the last read on **Browse**. Preview, install, update and enable need a readable catalogue. They are also refused when neither the feed nor its stored copy can be read.

### Publish a revocation {/* #publishing-a-revocation */}

Catalogue maintainers publish `revocations.json` on the default catalogue's `main` branch. Operators can select a different feed with `EXTENSION_REVOCATION_URL`. This feed can deny access but cannot add extensions, raise trust or erase data.

```json
{
  "schemaVersion": 1,
  "removed": [{ "id": "withdrawn-example", "reason": "No longer maintained" }],
  "critical": [{ "id": "affected-example", "reason": "Security issue", "maxVersion": "1.2.0" }]
}
```

Supply both arrays, even when empty. Validate the entire document before publishing. A valid list replaces the previous one, so omitting a denial lifts it. `maxVersion` is inclusive. Omit it for an untrusted publisher who could simply change the declared version. Multiple applicable denials use the widest range.

For the publishing workflow, see [Build an external extension](../developer/building-an-external-extension.md#publish).
