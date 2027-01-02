---
title: Set up OpenConditions
sidebar_label: OpenConditions
description: Choose local feeds or a remote server for road events, traffic and other observations, then verify the source on the map.
---

# Set up OpenConditions

[OpenConditions](https://github.com/OpenConditions/openconditions) is an optional extension. It can supply road closures, traffic and other observations where feeds are available. You can route without it. Without a road conditions provider, routes cannot account for reported closures.

- [Run local services](#installing-openconditions) to choose and import feeds, accept reports, federate or supply traffic data to Data Manager and Martin.
- [Read public data from another server](#read-public-data-from-another-server) to display observations without running local services. Its operator can see requested areas, filters and record IDs.

Check [data-use permissions](../administration/integrations-administration.md#data-use-policy) for each feed. A feed that forbids display stays hidden. A feed that forbids derived use or retention cannot supply routing, even if you can display it.

Both options install [third-party code](../administration/community-extensions.md#browsing-and-installing) in the API and browser. Run the commands from the instance directory as its owner, with the API running. Review the publisher, requested access, networks, database grants and shared credentials before approving an install.

## Run local services {/* #installing-openconditions */}

Leave `remoteEndpoint` empty. A fresh install starts ingest and contributions by default.

Check the version in the preview before installing. The administration page needs the importer platform in both OpenMapX and OpenConditions. Version 0.12.0 of OpenConditions starts polling every feed it can and cannot use this page. If the preview still offers 0.12.0, stop here and wait for a compatible release. With the importer platform, a new installation contacts no feed publisher until you approve a feed.

```bash
openmapx ext preview openconditions
```

Read the review. Set `FINGERPRINT` to the value shown after **Confirmation**. Replace `maps.example.org` with your own lower-case DNS name. It marks every record this instance creates and **can never change**. OpenMapX manages shared secrets and database access.

```bash
openmapx ext install openconditions \
  --confirmation "${FINGERPRINT:?Set the reviewed fingerprint}" \
  --set instanceId=maps.example.org
```

On a fresh installation, let the primary ingest service initialize the database before enabling the second ingest process. Check that `openconditions-ingest` and `openconditions-contributions-api` start and the `openconditions` and `crowd-reports` integrations load. The host refreshes a running Data Manager when a road conditions endpoint or credential changes. Wait for the command to finish before starting a data job. If it stops early, [recover the extension](../administration/community-extensions.md#preview-admission-and-failures).

### Choose feeds {/* #check-the-feeds */}

Sign in as an administrator and open **Admin → Data → OpenConditions**. The page controls the service installed on this server. If it can't, it says why and what to do.

1. In **Feeds**, search for a name, ID or operator, or filter by kind and country. Open a feed to read its licence, permitted uses, required notice, request limits and the servers it contacts. `fi-digitraffic-events` supplies Finnish road events without a key.
2. Under **Settings**, choose which parts of the feed to keep and whether to collect for display, routing or both. Traffic feeds can be large, so check the expected load in the review.
3. Choose **Review and approve**. The review lists every stored setting before and after the change, what is taken away first, the terms, the requests and the expected load. It contacts no publisher.
4. If **Uncertain costs** appears, read each risk. Daily estimates cannot cap all downloads and writes. High-volume feeds need a database limit, and their first poll is a [trial](#when-a-feed-waits) that measures the load. Cancel and select fewer feeds or outputs, or tick the separate box to accept the risk for this change. A new preview asks again.
5. Confirm the terms, enter a reason and choose **Apply**. OpenConditions checks the load again. If it refuses the change, read the reason and choose **Preview again**. **Decisions** lists the risks the service recorded under **Accepted risks**.
6. If the feed needs a key, open **Credentials** and choose **Enter** for its account. The service stores the values encrypted and uses them without a restart. Nobody can read them back. Some providers ask for a login on their own page instead. A few feeds also need an option such as a subscription ID, which stays under **Admin → System → Services → openconditions-ingest → Configuration**.
7. For a locally polled feed, check in **Status** that the feed is taken up and isn't listed under **Feeds that stand still**. **Being fetched now** counts only the requests under way at that moment, and **Data** says separately how current the data is. Then look for a known observation in its coverage. Verify [OSM query access](./osm-data-queries.md#openconditions) if the feed needs map data.

**Supplied by a peer** means another instance supplies the feed. Local polling stops, so the feed appears under **Feeds that stand still**. An earlier local poll cannot tell you how current the peer’s data is. Check a known observation in its coverage.

If something else changed since the preview, nothing is applied and you get the current one to read. The same goes for credentials and paused feeds that somebody else changed while you looked at them. Restrictions take effect before the rest of a change is tried.

If the answer to any of these actions is lost, the page says that the outcome is unknown and sends nothing more until you choose **Look up the result**. You can look again as often as you like. If you close the dialog first, the question stays at the top of the page.

If you see **Request received, outcome unknown**, do not repeat the action. Another process may still be working. Choose **Look again** later. If the original process has stopped without recording a decision, check the service, the decision history and any changes at the provider. Close the dialog and confirm what you checked at the top of the page. This clears the warning without sending the request again.

A pending decision can already restrict what leaves the instance. Check again after the trial. If the original process has stopped and the decision is still pending, use the preview token shown on the page to close the attempt on the host. Replace `PREVIEW_TOKEN` with that value.

```bash
docker exec openmapx-openconditions-ingest node dist/instance.js interrupt PREVIEW_TOKEN --reason "original process stopped"
```

Look up the decision again. The restrictions stay in force. Preview the remaining changes before you apply them.

You can also set an account's credentials as variables of the service in the [private environment file](../install/managing-services.md#configuring-a-service). Use one of the two ways for an account. If both supply values, the service uses neither.

### Keep feeds running

| To                                         | Open                              | What happens                                                                                                                         |
| ------------------------------------------ | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Stop a feed for a while                    | **Feeds → Pause**                 | The approval stays. **Resume** lets the feed go on.                                                                                  |
| Withdraw a feed at once                    | **Feeds → Deny at once**          | Polling stops and its records leave the public API, exports and federation, without a preview.                                       |
| Keep a large feed from delaying the others | **Feeds → To the second process** | `openconditions-ingest-heavy` polls it. [Enable that service](../install/managing-services.md) first, or nothing does.               |
| See or limit what the selection takes      | **Costs and limits**              | If even the low estimate exceeds a limit, the service refuses to add that load. Accepting a risk cannot override this refusal.       |
| Update or go back to other importers       | **Importers**                     | Importers are code, so a publisher or importer you haven't accepted yet needs its own confirmation. Nothing is installed until then. |
| See who decided what                       | **Decisions**                     | Lists decisions made here and on the host with their reasons.                                                                        |

If a change leaves a gap, the review says which data may be missing and for about how long. A feed that moves to the other process can have to wait until its publisher may be asked again. **Show times** lists when each part of the feed expires and when it is next requested.

If a feed defined on this instance would send credentials to a server that no importer release sends them to, the review lists the account and the server and asks for a separate confirmation. Confirm only if you trust whoever runs that server with the credentials.

A feed waits for review when its terms, rights, servers or credentials change. If the review shows **Some uses held back**, review that feed on its own. Check which stored records would become available and what other servers could copy before restoring a use. A bulk approval leaves those restrictions in place.

**Status** shows the last poll and how long its data counts as current. OpenMapX asks for stored records only. Opening an area or place does not start a publisher lookup. An on-demand feed can therefore be empty even while the service is healthy.

Open a feed to see **Publisher addresses**. Some feeds read several addresses, and if one fails, the others go on. Look for the one that is out of date.

A feed can collect data of several publishers. OpenConditions leaves out records whose licence it doesn't know, or whose licence forbids passing them on or commercial use. The feed then shows how many sources are left out, with the licence each one states. Nothing is broken. If a licence does permit both, [report its text](https://github.com/OpenConditions/openconditions/issues).

Camera stills need separate permission. The OpenMapX image proxy checks the source, camera and view before contacting the publisher. An open card checks permission every 30 seconds. Hiding the tab or losing permission removes the picture. OpenMapX does not embed a live player. A link to the publisher opens its own site.

After a denial or withdrawal, make a new lookup and check **Status**. A pause keeps the approval. Previously displayed answers, images and directions may still be visible. Refresh the map and request a new route. Live traffic updates on a separate cycle. Check the last successful update before relying on it.

Self-hosted routing ignores speeds baked into Valhalla tiles because it cannot check which feeds still authorize them. Live speeds and closures remain available. If another application reads Valhalla directly, activate a clean street graph before reconnecting it. See [Graph maintenance pauses](../administration/monitoring.md#graph-maintenance-pauses).

Only signed-in administrators can use this page. OpenMapX creates the administration token and keeps it out of the browser. Extension backends run in the API process and can read that token. Install only backends you trust to administer this instance. Keep port 4101 inside the Docker network.

Heavy ingestion and federation are optional. For traffic-flow tiles also configure [Martin](./map-tiles.md#martin-overlays). Without a flow tile provider, Martin can be healthy while the layer stays empty.

A point counter can report a speed without changing the route. A [measured stretch](../developer/service-manifest.md#road-conditions-feeds) can affect the ETA even when it covers only part of a routing edge. Valhalla blends the measured speed with its usual speed in proportion to the distance covered. It uses that blend across the edge, so a trip that starts or ends on the edge can still see the effect of a queue farther along it.

### When a feed waits {/* #when-a-feed-waits */}

**Status → Feeds that stand still** says why nothing is fetched for a feed. Feeds that need you come first, and only those count in the number on the tab.

| What you see                                       | What to do                                                                                                                  |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| The trial ended without a result                   | Nothing. The next one starts by itself, after ten minutes at first and a day at most. Open the feed to see when.            |
| An address may not be asked again yet              | Nothing. The feed goes on by itself.                                                                                        |
| The service is behind with summaries               | Nothing at first. It catches up by itself. If it doesn't within a few hours, open the service log.                          |
| A limit stopped the feed, or a daily limit is used | Open the feed. It shows the limit, the excess and what helps. After that the feed goes on by itself.                        |
| It needs a limit for the database                  | Set one under **Costs and limits**. Large feeds and road graphs wait for it.                                                |
| There is no room for its data                      | Free storage or raise the limit. The feed then goes on by itself.                                                           |
| An administrator denied it                         | Nothing, if that still stands. Otherwise review and approve the feed. Stored records stay held back until you restore them. |

A trial measures how much a large feed downloads, writes and stores on your server. It repeats until it gets a result. **Costs and limits** lists each feed whose measured load doesn't fit a limit.

**The service is behind with past readings** concerns the summaries of earlier speeds and the removal of old readings. The service keeps trying by itself. Polls of large feeds stop only once the summaries are more than a day behind. If the message stays for hours, open the service log.

Counts under **Coverage & freshness** can be up to half a minute old.

If OpenConditions is newer than OpenMapX, the page can show a general text in place of a reason it doesn't know. Where the service explains it in English, you can read that as well. Update OpenMapX to see the full text. A setting that this OpenMapX doesn't know can't be changed here.

### On the host {/* #on-the-host */}

The [`instance` command](https://github.com/OpenConditions/openconditions/blob/main/docs/feeds.md#approve-feeds) in the ingest container makes the same decisions as the page, for example while the API is down. Some tasks are only available there:

| Task                                        | Why not on the page                                                                                                     |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Save and check the setup                    | It needs the recovery key. Key and export together open every credential, so the key must never pass through a browser. |
| Restore a setup or a database               | The services that the page talks to don't run yet.                                                                      |
| Erase records and block peers               | The commands belong to the service's own operator tools.                                                                |
| Release a restored instance                 | You confirm what only the host can show, such as that the earlier installation no longer runs.                          |
| Import a release bundle larger than 128 MiB | The page doesn't accept more.                                                                                           |

#### If the service is not running {/* #if-the-service-is-not-running */}

`docker exec` needs a running container. If ingest is stopped or keeps restarting, use a one-off container instead, for example to withdraw a feed in an emergency. Only the database has to run. From the OpenMapX directory on the host, define a shell function.

```bash
instance() {
  docker compose --env-file infra/docker/.env \
    -f infra/docker/state/host/configuration/current/docker-compose.generated.yml \
    run --rm --no-deps --pull never openconditions-ingest node dist/instance.js "$@"
}
instance deny fi-digitraffic-events --reason "the publisher withdrew its permission"
```

Expect a line that starts with `Denied`. If it says that the denial could not be confirmed, stop the services that hand out the data until it can.

```bash
openmapx services stop api openconditions-ingest
```

Add `openconditions-ingest-heavy` and `openconditions-federation` if you run them.

The same function runs every other `instance` command, such as `instance credentials revoke <account> --reason "<why>"`.

#### Save the setup {/* #save-the-setup */}

**Status** compares the recorded export revision with the current revision. Check the copy away from the host separately. Keep an independent log of restrictions, revoked credentials, erasures and blocks even when the revisions match.

Make the recovery key once and keep it in your password manager, away from this host and from the export.

```bash
umask 077
openssl rand -hex 32 > recovery-key
```

Then save the setup from a private directory. The commands copy the key into the container for this one export and remove both files from it again.

```bash
(
  set -eu
  umask 077
  ingest=openmapx-openconditions-ingest
  copy=$(mktemp -d ./setup.XXXXXXXX)
  work=$(docker exec "$ingest" mktemp -d /tmp/setup.XXXXXXXX)
  trap 'docker exec "$ingest" rm -f "$work/key" "$work/export" && docker exec "$ingest" rmdir "$work"' EXIT
  docker exec -i "$ingest" sh -c 'umask 077; cat > "$1"' sh "$work/key" < recovery-key
  docker exec "$ingest" node dist/instance.js setup export --out "$work/export" --recovery-key "$work/key" --reason "weekly copy"
  docker exec "$ingest" node dist/instance.js setup verify "$work/export" --recovery-key "$work/key"
  docker exec "$ingest" cat "$work/export" > "$copy/setup"
  docker exec "$ingest" cat "$work/export" | cmp - "$copy/setup"
  printf 'Verified %s/setup\n' "$copy"
)
```

Check for `Verified` and the file path. Store that copy away from the host, separate from the key. If the command stops early, check for files left in the temporary directory and repeat with a fresh export. A matching revision alone cannot confirm that your copy arrived.

An OpenMapX [instance backup](../administration/backup-and-restore.md) holds the whole database with these decisions. The setup export is for the case that no backup can be restored. The [OpenConditions guide](https://github.com/OpenConditions/openconditions/blob/main/docs/backup-restore-upgrade.md#restore-the-setup) explains how to restore one.

### After a restore {/* #after-a-restore */}

A restored database doesn't know what you denied, revoked or erased after the backup was made. OpenConditions therefore holds itself after every restore: it contacts no publisher and shows no data. **Status** says what it was restored from and what it waits for.

1. Check your independent log starting before the replay time shown in **Status**. Include requests already in progress at that time. Repeat later denials under **Feeds** and revoked credentials under **Credentials**. Repeat erasures and blocked peers [on the host](https://github.com/OpenConditions/openconditions/blob/main/docs/backup-restore-upgrade.md#have-the-instance-go-on).
2. Make sure that no other copy of this installation runs.
3. Confirm both and release the instance:

   ```bash
   docker exec openmapx-openconditions-ingest node dist/instance.js setup resume \
     --previous-stopped --restrictions-current --reason "checked against the log"
   ```

Polling starts a few minutes later. **Status** then shows which products are complete again.

## Read public data from another server

Choose a trusted HTTPS API and review its terms. Keep the path prefix, such as `/api`, and omit credentials, query parameters and fragments. The extension keeps the local operator token private. Its operator chooses the feeds. **Admin → Data → OpenConditions** has no control over a remote server.

For a private network or a server that requires a token, [set up a proxy](#authenticate-a-remote-endpoint) first. Use its HTTPS URL for `remoteEndpoint`, for example `https://conditions.internal:8443/api`. The server still supplies only public observations.

Use the same two `--skip-service` flags for preview and installation.

```bash
openmapx ext preview openconditions \
  --skip-service openconditions-ingest \
  --skip-service openconditions-contributions-api
```

Read the review and set `FINGERPRINT` to the value shown after **Confirmation**. Replace the example URL with the API base URL you reviewed.

```bash
openmapx ext install openconditions \
  --confirmation "${FINGERPRINT:?Set the reviewed fingerprint}" \
  --skip-service openconditions-ingest \
  --skip-service openconditions-contributions-api \
  --set remoteEndpoint=https://conditions.example.org/api
```

Turn off `crowd-reports` in **Admin → Integrations** whenever you skip the contributions API. Otherwise visitors can try to submit reports that will never arrive.

### Declare the remote operations

In **Admin → Settings → Data use**, add the entry below to **Remote extension operations**. Preserve existing entries for other integrations. The example uses version `0.12.0`. Check the installed version and permitted operations before saving. Keep tokens out of the declaration.

The extension in the importer platform checkout requests stored data. For an existing declaration, add `"acquisition": "stored"` to the query rules for `/features`, `/features/:id` and `/observations/latest` as shown below. This rule allows only the value `stored`. Also add `"use": "list"` and `"order": "list"` to the rules for `/situations`. Without them the host refuses these requests, and the map, trips and routes get no road conditions from this server. Save the change and approve the revised operations again. The remote server still receives the area or record ID.

For a public endpoint without authentication, save the entry and [approve the requests](#approve-and-verify-requests). For a proxy, [change the authentication and network fields](#authenticate-a-remote-endpoint) before saving.

<details>
<summary>JSON for the OpenConditions API</summary>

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
          "acquisition": "stored",
          "bbox": "bbox",
          "kind": "list",
          "canonical": "integer",
          "expand": "list",
          "limit": "integer",
          "cursor": "cursor"
        }
      },
      {
        "purpose": "query",
        "path": "/features/:id",
        "query": { "acquisition": "stored", "expand": "list" }
      },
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
          "use": "list",
          "order": "list",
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
          "acquisition": "stored",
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

</details>

### Authenticate a remote endpoint

Ask the server operator to [protect reads with an HTTPS reverse proxy](https://github.com/OpenConditions/openconditions/blob/main/docs/reverse-proxies.md#protect-remote-reads-from-openmapx) and block direct access to ingest. The proxy must check a dedicated bearer token on every read, return 401 or 403 on failure and **remove the Authorization header** before forwarding to ingest. Never use the OpenConditions operator token for remote access. The OpenMapX API container must trust the certificate for the proxy hostname.

For a private proxy, confirm its addresses with the operator. In the [remote operations entry](#declare-the-remote-operations), replace `"schemaVersion": 1` with the four fields inside the braces below. Keep the other fields, including the operations.

```json
{
  "schemaVersion": 2,
  "auth": "proxy-bearer",
  "network": "private",
  "privateAddresses": ["10.2.3.4"]
}
```

Replace the example address with one to eight distinct private IPv4 or unique local IPv6 addresses in canonical form. Every DNS answer must be on the list. If the URL uses a literal private IPv4 address, list only that address. For IPv6, use a DNS name. For a public HTTPS proxy, set `network` to `"public"` and `privateAddresses` to `[]`. OpenMapX refuses redirects, loopback, link-local and metadata addresses.

Save the declaration. Under **Proxy access**, verify the installed extension, URL including port and path, addresses and operations. Enter the token alone in **Proxy token** and choose **Save token**. Keep the token out of the URL and extension configuration.

### Approve and verify requests

Saving a declaration or token grants no access. Under **Approved source IDs**, review the server, path prefix and operations. **Local queries only** also blocks private remote endpoints.

1. Select `remote.openconditions.discover` and save. If **Local queries only** is on, [review all recipients](../administration/integrations-administration.md#keep-queries-local) before turning it off separately.
2. Wait for discovery to retry, then refresh **Data use**. Approve `remote.openconditions.query` only if this server may receive map areas, filters and record IDs. Approve `remote.openconditions.health` separately for status checks. Listed sources supply attribution and receive no automatic network access.
3. Find an observation in the server's coverage and check its credits.

Setting `remoteEndpoint` leaves local services running. Reads use the remote server even if it goes down. Clear the setting to return to local ingest. Without either source the integration shows **Unconfigured**, makes no requests and registers no providers.

After changing the installation, endpoint or configuration, review and approve the new destination and operations again. Remove the selections to stop requests. Removing the declaration also revokes access. Saving `[]` removes declarations for **all** integrations.

### Replace or remove a proxy token

Revoke a compromised token at the proxy immediately. For a planned rotation, allow the new token at the proxy, choose **Replace token** in OpenMapX, [approve and verify requests](#approve-and-verify-requests) again and retire the old token at the proxy.

**Remove token** stops authenticated reads. Deleting the declaration or changing the endpoint in settings deletes the stored token. If you switch back, enter the token and review the operations again.

If requests fail, check the last connection error, DNS answers, certificate chain and proxy logs. Keep authorization headers out of logs. When restoring a backup, use the same database baseline and restore the matching secrets key. If the key is unavailable, replace the token and review the grants. Omit authenticated entries when copying settings to a host without version 2 support. An older host can reject the entire list.

## Update or reinstall OpenConditions

### Move on from 0.12.0 or earlier {/* #first-release */}

Releases after 0.12.0 need an empty database. They can't read one of 0.12.0 or earlier, and ingest stops there with `unsupported migration history in conditions`. Everything collected so far is lost, and so are the instance's keys, so federation peers have to pin it again.

1. Note the feeds and credentials you use. [Back up the host](../administration/backup-and-restore.md).
2. [Remove the extension and purge its data](../administration/community-extensions.md#uninstalling-and-what-happens-to-the-data) with `openmapx ext remove openconditions` and `openmapx ext purge openconditions`. The purge can't be undone.
3. Delete the settings that no longer exist from `infra/docker/.env`. The release notes list them.
4. [Install it again](#installing-openconditions) with the same instance ID and [choose your feeds](#check-the-feeds). Nothing is polled before that.

### Later updates

Keep your database and instance ID. Read the [release notes](https://github.com/OpenConditions/openconditions/releases) for every version you pass and [back up the host](../administration/backup-and-restore.md).

1. Schedule downtime. Stop automatic restarts, the second ingest process, federation and contributions. [Save the setup](#on-the-host) and check the copy. Stop primary ingest last. Close all database clients, including idle connections and clients outside the stack. Leave PostgreSQL running.
2. If the release notes specify a supported schema change, follow the [stopped migration procedure](https://github.com/OpenConditions/openconditions/blob/main/docs/backup-restore-upgrade.md#upgrading) with the new ingest image, setup file and recovery key. Wait for `Schema and setup verified`. Startup checks an existing database and refuses an unexpected schema.
3. Start the new primary ingest service on its own. Confirm it has accepted the installed release. Resolve any recovery hold or halted importers before reconnecting clients. After restoring a backup, follow [After a restore](#after-a-restore).
4. Start the other services from the matching release and check **Status** for each process. If a service refuses the release, leave affected clients stopped and check its logs.

Approvals, feed settings and entered credentials stay. Afterwards open **Admin → Data → OpenConditions → Status**. A feed whose terms or requests changed waits for your review. A new image brings its own importers unless you chose **Keep this release** under **Importers**.

If you run federation, compare the protocol version in the release notes with your peers' versions before updating. Remove `capabilities` from the actor setting if it is still there. The service states them itself and doesn't start otherwise.

An update keeps your service selections and secrets. Both contributions and federation require a healthy primary ingest service. A reinstall applies the defaults again. For a remote-only reinstall, repeat both skip flags on both commands.

See [Using OpenConditions with OpenMapX](https://github.com/OpenConditions/openconditions#using-openconditions-with-openmapx) for licensing, regional graph coverage, reporting and federation.
