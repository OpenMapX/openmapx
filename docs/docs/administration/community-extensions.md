---
title: Install and manage extensions
description: Review third-party access, install OpenConditions or a standalone integration, handle security advisories and recover failed changes.
---

# Install and manage extensions

Browse the catalogue, check installed versions and change settings under **Admin → Extensions**. The host operator reviews and installs extension packages and decides when to update, disable, enable or remove them and delete retained data. To configure a feature already available on your instance, start with [Integrations](./integrations-administration.md).

:::warning[Install only code you trust]

Backend code runs in the OpenMapX API process with access to instance credentials, the database and users' data. Browser code runs with the visitor's session and page access, including an administrator's, in the web app and mobile web view. Neither runs in a sandbox. Review the publisher, source and exact release before approving an installation.

:::

Web administration cannot deploy executable extensions, render a generation, change which services are selected or control deployed containers. Checking for an OpenMapX update still pulls the release manifest image and writes the release cache.

## Install from the catalogue {/* #browsing-and-installing */}

1. Open **Admin → Extensions → Browse**. Check the ID, version, compatibility, [trust tier](#trust-tiers) and last successful [revocation check](#revocations-and-installed-extensions).
2. On the host, run `openmapx ext preview <id>`. For a direct install, replace the ID with a public HTTPS URL for `extension.json` in both the preview and install commands. Omit credentials, queries and fragments. Direct installs always have community trust. Updates use the same URL, so [choose one that always serves the newest release](#update-a-direct-install).
3. If the preview lists **Optional services to start**, decide which ones to run. To leave one off, repeat the preview with `--skip-service <service-id>`. Repeat the flag for each service you want to skip. The host refuses to skip a service that another selected service needs.
4. Check which integrations run server or browser code. For each service, check the repository commit, image digest, [access](#service-security-rating), exposed ports and bind addresses. Verify what data each component sends outside your instance and which components receive each secret. Resolve any problems before proceeding.
5. Run `openmapx ext install <id> --confirmation <fingerprint>` with the fingerprint and the same `--skip-service` options from that review. Supply required settings as shown in the [CLI example](#use-the-cli). OpenMapX creates generated secrets for you. If the review changes, inspect it again.
6. Wait for the host command to finish, then check **Extensions → Installed**, **Integrations** for loaded providers and **System → Services** for running containers. Test the feature in the app. Optional services can still be off and provider credentials missing.

### Trust tiers

**Built-in** components ship with OpenMapX. **Verified** entries come from the default catalogue, which pins an exact manifest ID, version, URL and SHA-256 digest. The host checks these, full service commit pins and integration archive digests. A mismatch blocks installation. **Community** includes unpinned entries, added catalogues and direct manifest URLs.

Verification relies on the catalogue maintainers reviewing the exact source, bundles, images, access, outbound requests and data licensing for that version. The host can verify file identity but cannot assess the quality of that review. Both tiers use the same container restrictions.

### Evaluate service access {/* #service-security-rating */}

The service rating (1–8) describes declared access. Read the factors even for a high score. It cannot evaluate executable code. An integration that runs inside the API or page gets no container rating.

- Check all host ports, including IPv6 addresses. Treat host networking, privileged execution, host directories, devices, GPUs, extra Linux capabilities and logging drivers as sensitive. Host networking can also make a service appear to come from a trusted proxy.
- Review database roles, schemas and network peers. Services with `reachable-by-platform` share a network with the API, data-manager and other granted services. A `platform-service` grant can put several extensions on the same network. Require authentication between them.
- Review each `platform-data` grant. It gives the service a read-only copy of data your instance prepared, such as the OpenStreetMap extract or timetables. Confirm that the licenses of private feeds permit this use.
- Check requested memory and available network addresses. Community containers drop Linux capabilities by default, require a memory limit and have a 512-process/thread limit. These limits cannot guarantee the host has enough capacity. See [grants and networks](../developer/service-manifest.md#grants-and-networks).

### What happens on install

OpenMapX reserves component names, provisions requested database roles, stores approved settings, starts required services and the optional services listed in the preview, and waits for them before loading integrations. Skipped services are still registered and reviewed. You can [change their selection](../install/managing-services.md#service-selection) later. Services with a health check must pass it. Others must run unchanged for 30 seconds. The wait can take up to 15 minutes.

The API checks the host decision, the component files and the database inventory whenever it loads installed code. An extension loads only when all three agree and the extension is enabled. Restart each serve-only API process after a change so it reads the new state. Check **System → Health** and the API logs for files that are missing, changed or unreadable. Preserve recovery state. Editing managed files can also prevent rendering the stack. If an earlier installation has extension files or database rows without host records, rebuild the instance and reinstall the extensions from trusted sources.

## Add OpenConditions {/* #example-openconditions */}

[OpenConditions](https://github.com/OpenConditions/openconditions) adds road events, traffic flow and other local observations, plus community reports. Availability varies by region, configured feeds and [data-use permissions](./integrations-administration.md#data-use-policy).

You can route without OpenConditions. If no other provider supplies road conditions, routing cannot take reported closures into account.

### Installing OpenConditions

For local data, leave `remoteEndpoint` empty. A fresh install starts ingest and contributions unless you skip them.

**Choose feeds before installing.** An empty **Feeds this process polls** setting selects all feeds. The OpenMapX street region does not limit this selection. To restrict ingestion, set `SERVICE_OPENCONDITIONS_INGEST_OPENCONDITIONS_INGEST_FEEDS` in the private `infra/docker/.env` file before starting ingest. Use a comma-separated list of feed IDs from the selected OpenConditions version. Check access conditions, credentials and coverage for each. An unmatched name prevents startup.

1. Run `openmapx ext preview openconditions` on the host. Review the server and browser code, database grants, networks and any credentials shared between components.
2. Set `instanceId` to a stable identifier for this installation. **Keep it unchanged once recorded.** OpenMapX provisions shared secrets and database access. Leave those values under extension management.
3. Follow the [CLI example](#use-the-cli), then check that the command succeeded. Expect `openconditions-ingest` and `openconditions-contributions-api` to start and the `openconditions` and `crowd-reports` integrations to load.
4. In **Admin → System → Services → openconditions-ingest**, look up the variables for your feed keys under **Credentials** and other options under **Configuration**. On the host, run `chmod 600 infra/docker/.env`, set those variables in [the private file](../install/managing-services.md#configuring-a-service) and run `openmapx services update openconditions-ingest`. Check the service logs and look for a known observation in the feed's coverage. Verify [OSM query access](../guides/osm-data-queries.md#openconditions) if a feed needs map data.
5. Enable heavy ingestion or federation only if you intend to run those optional services. For traffic-flow tiles also configure [Martin](../guides/map-tiles.md#martin-overlays). Without a flow tile provider, Martin can be healthy while the layer stays empty.

The host refreshes a running Data Manager when an extension changes a road conditions endpoint or credential. Wait for the command to finish before starting a data job. If it stops early, [recover the extension](#preview-admission-and-failures).

### Approve a fixed data source

For an installed integration that declares a fixed data source, ask the author for its [operation declaration](../developer/building-an-external-extension.md#approve-a-static-source). Check the installed version, source, public HTTPS address, paths and parameters before adding it to **Remote extension operations** in **Admin → Settings**. Save, then review and select the corresponding query under **Approved source IDs**. Each integration can use one such source. Changing the installation or configuration requires a new review.

### Read public data from another server

Choose a trusted OpenConditions API and review its terms. Its operator can see the map and route areas you request, filters and record IDs. OpenMapX requests only public data and keeps your local operator token private.

To run without local services, use the same two `--skip-service` flags for preview and install. Run the preview as the instance owner with the API container running.

```bash
openmapx ext preview openconditions \
  --skip-service openconditions-ingest \
  --skip-service openconditions-contributions-api
```

Read the review and set `FINGERPRINT` to the value shown after **Confirmation**. Replace the example URL with the HTTPS API base URL, without credentials, a query or a fragment. If the endpoint requires a proxy token, follow the [authenticated setup](#authenticate-a-remote-endpoint) before granting access.

```bash
openmapx ext install openconditions \
  --confirmation "${FINGERPRINT:?Set the reviewed fingerprint}" \
  --skip-service openconditions-ingest \
  --skip-service openconditions-contributions-api \
  --set remoteEndpoint=https://conditions.example.org/api
```

In **Admin → Settings**, save the following JSON in **Remote extension operations** for the installed OpenConditions extension version `0.12.0`. Use the extension version shown by the host. This example uses a public HTTPS endpoint without authentication. Keep any path prefix such as `/api`. Never enter a token here.

```json
[
  {
    "schemaVersion": 1,
    "extensionId": "openconditions",
    "integrationId": "openconditions",
    "version": "0.12.0",
    "setting": "remoteEndpoint",
    "operations": [
      { "purpose": "discover", "path": "/sources", "query": {} },
      { "purpose": "health", "path": "/status", "query": {} },
      { "purpose": "health", "path": "/feeds/status", "query": {} },
      { "purpose": "health", "path": "/coverage", "query": {} },
      {
        "purpose": "query",
        "path": "/features",
        "query": {
          "bbox": "bbox",
          "kind": "list",
          "canonical": "integer",
          "expand": "list",
          "limit": "integer",
          "cursor": "cursor"
        }
      },
      { "purpose": "query", "path": "/features/:id", "query": { "expand": "list" } },
      {
        "purpose": "query",
        "path": "/situations",
        "query": {
          "bbox": "bbox",
          "limit": "integer",
          "kind": "list",
          "excludeKind": "list",
          "type": "list",
          "subtype": "list",
          "minSeverity": "list",
          "horizonDays": "integer",
          "cursor": "cursor",
          "domain": "list",
          "simplify": "number",
          "from": "time",
          "to": "time"
        }
      },
      { "purpose": "query", "path": "/situations/:id", "query": {} },
      {
        "purpose": "query",
        "path": "/observations/latest",
        "query": {
          "bbox": "bbox",
          "property": "list",
          "since": "time",
          "source": "list",
          "minConfidence": "list",
          "cursor": "cursor",
          "limit": "integer"
        }
      },
      {
        "purpose": "query",
        "path": "/observations/grid",
        "query": {
          "bbox": "bbox",
          "property": "list",
          "cellDeg": "number",
          "since": "time",
          "source": "list",
          "minConfidence": "list"
        }
      },
      { "purpose": "query", "path": "/segments.geojson", "query": { "bbox": "bbox" } },
      { "purpose": "query", "path": "/segments/conditions.json", "query": { "bbox": "bbox" } }
    ]
  }
]
```

Saving the declaration grants no access. Review the server, path prefix and operations under **Approved source IDs**. Select `remote.openconditions.discover` for the source catalogue and save. If **Local queries only** is on, review all recipients before turning it off separately. Wait for the extension to retry discovery, then refresh Settings. Approve `remote.openconditions.query` only if you want to send map areas, filters and record identifiers to this server. Approve `remote.openconditions.health` separately to allow status checks. The published sources supply attribution and remain subject to the data use policy. They receive no automatic network permission.

After an extension or configuration update, check the installed version and review the new operations and destination again. A change to the installation, endpoint or configuration invalidates the previous approvals. Remove the selections to stop requests, or save `[]` to remove all remote declarations. Restore a compatible declaration and repeat the review before resuming.

Whenever you skip the contributions API, turn off `crowd-reports` in **Admin → Integrations**. Otherwise people can try to submit reports that cannot reach the local service. The remote API provides observations only. Report submission, federation, Data Manager traffic feeds and Martin flow tiles require local services.

Check for a known observation in the remote server's coverage. Setting `remoteEndpoint` leaves local services running. Reads use the remote server even if it goes down. Clear the setting to use local ingest again. Without either source, the OpenConditions integration reports **unconfigured**, makes no requests and registers no providers.

#### Authenticate a remote endpoint

Use this option when OpenConditions runs on another machine and you want to limit access to its public data. Configure a dedicated HTTPS reverse proxy. It must check a separate bearer token on every read, return 401 or 403 on failure and **remove the Authorization header** before forwarding to ingest. Block direct access to the ingest port. Never use the OpenConditions operator token for remote access. The API container must trust the certificate for the configured hostname.

1. Set the extension’s `remoteEndpoint` to the proxy URL, for example `https://conditions.internal:8443/api`. Use a DNS name or a canonical private IPv4 address. For private IPv6, use a DNS name. Verify the addresses with the operator.
2. In **Remote extension operations**, keep the installed version, setting and operations from the example above. Replace the `"schemaVersion": 1` line in that entry with the following fields. Preserve any other entries.

   ```json
   {
     "schemaVersion": 2,
     "auth": "proxy-bearer",
     "network": "private",
     "privateAddresses": ["10.2.3.4"]
   }
   ```

   Use only the four fields inside the braces. Enter one to eight distinct addresses in the private IPv4 ranges or IPv6 unique local range. Use canonical spelling. Every DNS answer must be on the list. For a literal address, list only that address. For an authenticated public HTTPS service set `network` to `"public"` and `privateAddresses` to `[]`. Loopback, link-local and metadata addresses are blocked. The host refuses redirects.

3. Save the settings. Verify the installed extension, URL including port and path, addresses and operations shown in **Proxy access**. Enter the token alone in **Proxy token** and choose **Save token**. Keep the token out of the JSON, URL and extension configuration.
4. Review discovery, queries and health separately under **Approved source IDs** as described above. **Local queries only** also blocks private remote endpoints. Verify that discovery succeeds and search an area with known data. A health permission alone does not run a probe.
5. For rotation, allow the new token at the proxy, choose **Replace token**, approve the operations again and retire the old token at the proxy. Revoke a compromised token at the proxy immediately. **Remove token** stops authenticated reads. Deleting the declaration or changing the endpoint in settings deletes the stored token. If you switch back, enter the token and review the operations again. A new installation also requires a fresh review.

If the endpoint stops working, check the last connection error, DNS answers, certificate chain and proxy logs without logging authorization headers. When restoring a backup, restore the matching secrets key. If the key is unavailable, replace the token and review the grants. Use a backup from the same database baseline. If copying settings to a host without version 2 support, omit the authenticated entries. Otherwise the older host can reject the entire list.

### Update or reinstall OpenConditions

Keep your database and instance ID when updating from 0.11.0 to 0.12.0. Ingest runs the migrations at startup. Allow time for the review queue index to build, as writes to situations wait until it finishes.

If you run federation, remove any `protocolVersion` or `protocolVersions` settings in the actor capabilities that conflict with protocol 0.3 before updating. Conflicting settings prevent startup. If you use a registry, [back up its cache separately](https://github.com/OpenConditions/openconditions/blob/v0.12.0/docs/federation-onboarding.md#restoring-or-moving-the-database). Before connecting peers, [check for records whose IDs changed](https://github.com/OpenConditions/openconditions/blob/v0.12.0/docs/release-notes/federation-identity.md#check-changed-ids-after-ingest). Partial feeds can retain duplicates.

An update keeps your service selections and secrets. Both contributions and federation require a healthy primary ingest service. A reinstall applies the defaults again. For a remote-only reinstall, repeat both skip flags on both commands.

Older platform 1.0 hosts that lack `--skip-service` leave both optional services off on a fresh install. Check `openmapx ext preview --help` for the flag. Omit the flags on those hosts. For local data, set `instanceId` during installation, then manually enable and start ingest before contributions. See [Using OpenConditions with OpenMapX](https://github.com/OpenConditions/openconditions#using-openconditions-with-openmapx) for the commands, feed selection, licensing, regional graph coverage, reporting and federation.

## Standalone integrations

For a single integration without `extension.json`, use the host CLI. **Admin → Extensions → Local integrations** lists recorded installations and directories with missing or conflicting records. A directory alone does not let the API load code.

Review the archive and its source before installing it. A backend integration runs inside the API and can access instance data and credentials. Web code runs in visitors' browsers. Verify the SHA-256 against a value you trust. A checksum identifies the archive but cannot establish who published it.

On the host, replace `<artifact>` with the local path or a direct HTTPS URL without credentials, a query string or a fragment. Replace `<sha256>` with the 64 hexadecimal digits of the reviewed archive’s SHA-256.

```bash
openmapx integrations install <artifact> --artifact --sha256 <sha256>
openmapx services restart api
```

The archive and extracted files are each limited to 200 MiB. Links, unsafe paths, unbundled backend source and incompatible protocols are refused. Check **Local integrations** for the installation and **Integrations** for its load status. If the command loses its response, check **Local integrations** and the host audit at `infra/docker/state/host/control-audit.jsonl` before trying again.

To remove a standalone integration, verify its ID in **Local integrations**, then run the following commands. For code owned by an extension, [manage the extension](#uninstalling-and-what-happens-to-the-data) instead.

```bash
openmapx integrations remove <id>
openmapx services restart api
```

## Update or change settings {/* #updating-uninstalling-and-the-kill-switch */}

On **Installed**, open **Settings** to edit values used only by integrations. A setting that reaches any service or platform capability is read-only in Admin, including when an integration also receives it. On the host, run `openmapx ext settings <id> --set key=value` for ordinary values. For a secret, use `--set-file token=token.txt` or read one secret from standard input with `--set-file token=-`. Keep the file in the instance directory or in the directory where you run the command, because the launcher cannot reach files elsewhere. In `/` or a system directory such as `/root` or `/etc`, it cannot reach the current directory either. Give an absolute path in the instance directory, or run the command from another directory. Replace the example keys with names from the review. The host applies the affected services and updates any integration that shares the value. Preserve private settings in your [recovery kit](./backup-and-restore.md).

Check **Installed** for a newer compatible version. **Show pre-releases** opts in for that extension. On the host, run `openmapx ext preview <id>` and check the new code, access, ports and secret recipients. Run `openmapx ext update <id> --confirmation <fingerprint>`. Every update needs confirmation, even when permissions stay the same. Before it changes any components, the command creates a backup named `pre-extension-update-<id>-<time>` of the OpenMapX database and the extension's backup-enabled service volumes. It includes the volumes of services that are off, also when the extension is disabled, and existing volumes that only the new version marks for backup. If the backup fails, the update stops before replacing components. [Preserve host recovery state separately](./backup-and-restore.md).

Updates keep your optional service selections. New optional services stay off, even if they start by default on fresh installs. Changing the default leaves existing selections alone. Required dependencies still apply. Removing and reinstalling the extension applies the install defaults again, even if you kept its data.

Updating a disabled extension enables it on success. A changed publisher or trust tier blocks the update even after confirmation. The publisher is the original catalogue URL or, for a direct installation, the full manifest URL. The default catalogue retains its identity when switching between latest and pinned. An override has its own identity.

If the publisher removed a component, uninstall before installing the replacement. To change publishers, you must remove the old data too. Check backups and the implications below first.

### Update a direct install

The same commands update an extension that you installed from a manifest URL and that no catalogue offers. `openmapx ext preview <id>` reads the URL again and shows the version it serves now. **Installed** does not check these URLs for new versions.

An update always uses the URL you installed from, so choose one that serves the newest release. For a GitHub release, that is `https://github.com/<owner>/<repository>/releases/latest/download/extension.json`. A URL with a version in it cannot deliver a later release, and the URL of the next release counts as another publisher.

If a catalogue you use offers the extension later, its entry is used and also counts as another publisher. A pre-release is offered only after you select **Show pre-releases** for the extension.

### Disabling and enabling

Run `openmapx ext disable <id>` on the host. This keeps the files, approvals, settings and data. It unloads integrations and removes service containers. Check the command result and actual running state. If reload failed, old code may still serve requests. When a disabled extension's services are still selected or running, for example after an offline disable, **Needs attention** says so. Run `openmapx ext disable <id>` again to finish.

If another selected service needs this extension, the command lists the blocking roots. Review each one before running the suggested `openmapx services disable <root>` command. Then retry the disable or removal. If a previous change has already left the extension pending, use `openmapx ext disable <id> --deselect <root>` for each listed root you want to take out of selection. Repeat the option to name more than one. This changes selection only and leaves other extensions installed. The host keeps unnamed dependents selected and refuses unrelated edits until recovery finishes. If `OPENMAPX_ENABLED_SERVICES` controls selection, review the [service selection instructions](../install/managing-services.md) first.

Run `openmapx ext enable <id>` after addressing any [critical advisory](#revocations-and-installed-extensions). This starts the required services again and loads the integrations unless safe mode defers loading. Disabling clears the extension’s service selections. [Select and start](../install/managing-services.md#service-selection) any optional services you want again, including those that started by default at install. Failed startup leaves the extension disabled. Resolve version incompatibilities by updating or uninstalling it.

### Extensions this version cannot run {/* #extensions-this-version-cannot-run */}

At startup and every five minutes until a check completes, the API compares each installed extension with what this OpenMapX version supports. If it cannot run an enabled extension, the API leaves the extension's integrations unloaded and raises a critical item under **Needs attention**. **Installed** and `openmapx ext list` show the extension as enabled but not loaded. When the extension's own `extension.json` needs a newer version, its integrations are not loaded from the first start on. The extension's services keep running. Run `openmapx ext disable <id>` on the host, then update or uninstall the extension. The API never disables an extension itself.

### Uninstall and remove data {/* #uninstalling-and-what-happens-to-the-data */}

Remove the extension first. Purge only when you are ready to lose its data.

- `openmapx ext remove <id>` retains volumes, settings, credentials, database roles and schemas, and reserved names. Reinstall with the same ID, publisher and trust tier. If erasure requests remain pending, enable a safe version to process them before purging.
- Check the ID with `openmapx ext retained`. Run `openmapx ext purge <id>` to irreversibly delete retained data, including recorded anonymous volumes. Review detached, unrecorded volumes separately.

Confirm the purge at the prompt. Only pass `--yes` after verifying the extension ID and the data you will lose.

Neither choice deletes old backups, audit records or Activity jobs. Exports can omit unavailable extension handlers. Erasures received while disabled can run on reactivation. Requests received after uninstall cannot rely on that replay. Check retained data separately.

A partial removal leaves the remaining data listed. Wait for active database sessions or backups to finish. Check other containers using the network or volume. If a database role still owns objects in a retained restore database, follow the [restore procedure](./backup-and-restore.md) before retiring that database. Retry removal only after resolving the cause.

## Recover a failed change {/* #preview-admission-and-failures */}

If a command stops or loses its connection, run `openmapx control status` and check whether the original process and its effects have finished. Resolve an uncertain operation with [the host controls](../install/upgrading.md) only after verifying the outcome. Then run `openmapx ext recover <id>` on the host. Use the extension ID. A retry of the original command also resumes its pending decision. Complete recovery before changing other extensions or running a backup.

| Symptom                      | Action                                                                                                                                         |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Review expired or changed    | Fetch a fresh review and check the new version, access, settings and port bindings.                                                            |
| API unavailable              | Check that the selected instance is running its current API container. Follow [safe mode](./safe-mode.md) if extension code prevents startup.  |
| Image pull failed            | Check DNS, registry availability and limits. Community images must be publicly accessible. The host withholds host registry credentials.       |
| Service never became healthy | Inspect the service logs, memory, required settings, data preparation and dependency health.                                                   |
| Pending recovery             | Fix the reported problem and run `openmapx ext recover <id>`. For a dependency conflict see [Disabling and enabling](#disabling-and-enabling). |

If preparation stopped before publication, recovery restores the previous running state and reports when to review and run the change again. It does not repeat the pre-update backup. After publication it finishes the recorded change. Keep the backup named by the command.

If a live reload failed after the database commit, the new state is still recorded. Repair the problem and recover, or run `openmapx ext disable <id>` when the error offers that option. Restart serve-only API processes to unload old code.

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

Add custom HTTPS catalogue URLs without credentials, queries or fragments. They are stored in the database. A source outage can leave a partial list. **Installed** still works even when update availability is unknown. Use **Refresh catalogue** to bypass the normal 24-hour cache. A failed or fallback read shortens caching to one hour. Without Valkey, browsing fetches each time and explicit refresh is unavailable. For a community entry, the host commands read the extension's current manifest, so a review can show a newer version than the list. You install only the version you reviewed.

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
