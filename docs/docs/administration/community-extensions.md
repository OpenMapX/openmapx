---
title: Install and manage extensions
description: Review third-party access, install OpenConditions or a standalone integration, handle security advisories and recover failed changes.
---

# Install and manage extensions

A full administrator can add third-party integrations and container services under **Admin → Extensions**. To configure a feature already available on your instance, start with [Integrations](./integrations-administration.md).

:::warning[Install only code you trust]

Backend code runs in the OpenMapX API process with access to instance credentials, the database and users' data. Browser code runs with the visitor's session and page access, including an administrator's, in the web app and mobile web view. Neither runs in a sandbox. Review the publisher, source and exact release before approving an installation.

:::

## Install from the catalogue {/* #browsing-and-installing */}

1. Open **Browse** and search for the extension. Check its version, compatibility, [trust tier](#trust-tiers) and the last successful [revocation check](#revocations-and-installed-extensions). If you have an `extension.json` URL instead, use **Install from URL**. Direct installs always have community trust.
2. Open the review. Check which integrations run server or browser code. For each service, check its repository commit, image digest, [access](#service-security-rating), exposed ports and bind addresses. Verify what data each component sends outside your instance.
3. Enter required settings. Review **Goes to** for each secret. OpenMapX creates generated secrets for you. Resolve any problems before confirming. A changed review requires a new decision.
4. Confirm the installation and follow the job in **Admin → Activity**. Closing the dialog does not stop the job. Wait for success before making another change.
5. Check **Installed**, then **Admin → Integrations** for loaded providers and **Admin → System → Services** for running containers. Test the feature in the app. A successful install can still leave optional services off or provider credentials missing.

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

1. In **Admin → Extensions → Browse**, select **OpenConditions**. Review the server and browser code, database grants, networks and any credentials shared between components.
2. Set `instanceId` to a stable identifier for this installation. **Keep it unchanged once recorded.** OpenMapX provisions shared secrets and database access. Leave those values under extension management.
3. Confirm, then check **Activity** for success. Expect `openconditions-ingest` and `openconditions-contributions-api` to start and the `openconditions` and `crowd-reports` integrations to load.
4. Open **Admin → System → Services → openconditions-ingest**. Configure any keys required by your chosen feeds and apply the changes. Check the service logs and look for a known observation in the feed's coverage. Verify [OSM query access](../guides/osm-data-queries.md#openconditions) if a feed needs map data.
5. Enable heavy ingestion or federation only if you intend to run those optional services. For traffic-flow tiles also configure [Martin](../guides/map-tiles.md#martin-overlays). Without a flow tile provider, Martin can be healthy while the layer stays empty.

Consult the [OpenConditions repository](https://github.com/OpenConditions/openconditions) for feed selection, licensing, regional graph coverage, reporting and federation.

## Standalone integrations

For a single integration without `extension.json`, choose **Install integration**. Use an HTTPS repository with an optional ref, a direct HTTPS artifact URL with its SHA-256, or a local `.tar.gz` archive. The archive and extracted files are each limited to 200 MiB. Links, unsafe paths, unbundled backend source and incompatible protocols are refused.

Choose **Review source** and verify the ID, version, digest and resolved commit before installing. The review lasts ten minutes. An upload belongs to the administrator who prepared it. The job installs with community trust and tracks the original source.

**Local integrations** also lists CLI installs and files with missing or unknown ownership. A directory without an owner must be installed again through **Install integration** before the panel can manage it. **Remove** requires confirmation of the reviewed digest. If ownership or files changed, inspect the original job before taking further action. A pending change holds the component until the host can confirm installation or rollback.

## Update or change settings {/* #updating-uninstalling-and-the-kill-switch */}

On **Installed**, open **Settings** to edit extension-managed values. The individual service and integration forms identify settings owned by the extension. Update the bundle as a unit.

**Update** appears for a higher compatible version. **Show pre-releases** opts in for that extension. Check **What's new**, newly requested access, new code, host ports and any change to where secrets go. Keep the pre-update backup selected. It covers the OpenMapX database and backup-enabled service volumes. [Preserve host recovery state separately](./backup-and-restore.md).

Updating a disabled extension enables it on success. A changed publisher or trust tier blocks the update even after confirmation. The publisher is the original catalogue URL or, for a direct installation, the full manifest URL. The default catalogue retains its identity when switching between latest and pinned. An override has its own identity.

If the publisher removed a component, uninstall before installing the replacement. To change publishers, you must remove the old data too. Check backups and the implications below first.

### Disabling and enabling

**Disable** keeps the files, approvals, settings and data. It unloads integrations and removes service containers. Check the job and actual running state. If reload failed, old code may still serve requests. OpenMapX retries incomplete disables at startup and every five minutes.

Remove dependent services named on the admin overview from [service selection](../install/managing-services.md) so they cannot restart a disabled service. If `OPENMAPX_ENABLED_SERVICES` controls selection, remove affected services and dependent roots there and run `openmapx compose up` to apply it to the agent.

**Enable** starts the required services again and loads the integrations unless safe mode defers loading. Failed startup leaves the extension disabled. Resolve version incompatibilities by updating or uninstalling it.

### Uninstall and remove data {/* #uninstalling-and-what-happens-to-the-data */}

**Uninstall** removes the extension's containers, networks, repositories and integrations. Choose what happens to its storage.

- **Keep data** retains volumes, settings, credentials, database roles and schemas, and reserved names. Reinstall with the same ID, publisher and trust tier. If erasure requests remain pending, enable the extension to process them or remove the data.
- **Remove data** irreversibly deletes the retained resources, including recorded anonymous volumes. To do this later, use **Installed → Data kept from uninstalled extensions → Remove data**. Review detached, unrecorded volumes separately.

Neither choice deletes old backups, audit records or Activity jobs. Exports can omit unavailable extension handlers. Erasures received while disabled can run on reactivation. Requests received after uninstall cannot rely on that replay. Check retained data separately.

A partial removal leaves the remaining data listed. Wait for active database sessions or backups to finish. Check other containers using the network or volume. If a database role still owns objects in a retained restore database, follow the [restore procedure](./backup-and-restore.md) before retiring that database. Retry removal only after resolving the cause.

## Recover a failed change {/* #preview-admission-and-failures */}

Open **Admin → Activity** and inspect the original job. A timeout or lost connection leaves the outcome uncertain. A job ID or HTTP 202 confirms only that OpenMapX accepted the request. Avoid submitting it again while a job is active.

| Symptom                      | Action                                                                                                                                             |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Review expired or changed    | Fetch a fresh review and check the new version, access, settings and port bindings.                                                                |
| HTTP 429                     | Respect `Retry-After`. Preview and install/update each have a separate limit of one request per 30 seconds per network peer.                       |
| Image pull failed            | Check DNS, registry availability and limits. Community images must be publicly accessible. The agent withholds host registry credentials.          |
| Service never became healthy | Inspect the service logs, memory, required settings, data preparation and dependency health.                                                       |
| Pending recovery             | Read which rollback steps failed. Fix those conditions and use **Retry recovery** after automatic retries finish. Check for services left stopped. |

Failed installs and updates attempt rollback. If undoing the change fails, the job retains ownership and retries after 2, 10 and 30 minutes. It cannot be cancelled. Further installs, updates and changes to the affected extension can be blocked until recovery finishes. If the selection names a service that disappeared, restore it or correct the selection before retrying.

If installed code prevents startup, follow [Safe mode and recovery](./safe-mode.md). Safe mode skips extension code in the API but leaves service containers running. Offline disable requires a running PostGIS service.

## Use the CLI

Use a private working directory containing a full administrator's Better Auth session cookie in a file you own, mode `0600`, with one link. Include only the session cookie name and value. The launcher mounts the instance and working directories. Confirm the target HTTPS origin before sending an administrator session.

```bash
cd "$HOME/.local/state/openmapx"
export OPENMAPX_ROOT_DIR=/srv/openmapx
openmapx extensions preview openconditions --session-file admin-session
```

Read the review and copy its `confirmation` fingerprint. Wait at least 30 seconds because install acquires another preview. Replace the sample instance ID and set `FINGERPRINT` to the reviewed value before continuing.

```bash
openmapx extensions install openconditions \
  --confirmation "${FINGERPRINT:?Set the reviewed fingerprint}" \
  --set instanceId=example-maps \
  --session-file admin-session
```

Use `--set-file key=path` or `--set-file key=-` for secrets. Command-line values can appear in process lists and shell history. Keep session files and secrets out of shared directories and remove temporary copies when finished.

A changed fingerprint requires a new review. An update without confirmation cannot add grants, required settings, host ports, integrations, new execution contexts or secret recipients. Follow the queued job in **Activity**. See the [CLI reference](../developer/cli-reference.md) for update, removal and recovery commands.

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

A catalogue can block new installs and updates. Only the separate revocation feed automatically acts on installed copies. A withdrawn extension stays running with a warning. A critical advisory disables affected versions by default and preserves their data. Update to a fixed version or uninstall. Enabling despite the advisory requires explicit acknowledgement, recorded in the audit log. A changed reason or affected version range requires a new decision.

`extensions.remoteDisable` controls automatic disabling. `extensions.revocationCheck` controls the daily request. Both default to on. Read them with `GET /api/admin/settings` using an [administrator session](../developer/using-the-api.md). To change them, send `PATCH` to the same endpoint with the changed keys and boolean values as a flat JSON object. Check the returned values.

Even without daily checks, opening the store can refresh the feed hourly, and preview, install or update can fetch it. OpenMapX applies the stored list at startup and every five minutes.

If the feed is unreachable or malformed, the last readable denials remain in force across restarts. On a new installation with no successful read, only catalogue denials apply. Check the last read on **Browse**. If the stored copy itself is unreadable, enabling is refused. Previews and installs can also be blocked with `EXTENSION_REVOCATION_UNVERIFIED`.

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
