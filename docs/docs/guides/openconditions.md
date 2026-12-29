---
title: Set up OpenConditions
sidebar_label: OpenConditions
description: Choose local feeds or a remote server for road events, traffic and other observations, then verify the source on the map.
---

# Set up OpenConditions

[OpenConditions](https://github.com/OpenConditions/openconditions) is an optional extension. It can supply road closures, traffic and other observations where feeds are available. You can route without it. Without a road conditions provider, routes cannot account for reported closures.

- [Run local services](#installing-openconditions) to import feeds, accept reports, federate or supply traffic data to Data Manager and Martin.
- [Read public data from another server](#read-public-data-from-another-server) to display observations without running local services. Its operator can see requested areas, filters and record IDs.

Check [data-use permissions](../administration/integrations-administration.md#data-use-policy) for each feed. A feed that forbids display stays hidden. A feed that forbids derived use or retention cannot supply routing, even if you can display it.

Both options install [third-party code](../administration/community-extensions.md#browsing-and-installing) in the API and browser. Run the commands from the instance directory as its owner, with the API running. Review the publisher, requested access, networks, database grants and shared credentials before approving an install.

## Run local services {/* #installing-openconditions */}

Leave `remoteEndpoint` empty. A fresh install starts ingest and contributions by default.

**Choose feeds before starting ingest.** Leaving **Feeds this process polls** empty selects every feed, even outside the OpenMapX street region. To restrict imports, set `SERVICE_OPENCONDITIONS_INGEST_OPENCONDITIONS_INGEST_FEEDS` in the private `infra/docker/.env` file. Use comma-separated feed IDs from the installed version. An unknown ID prevents startup.

```bash
openmapx ext preview openconditions
```

Read the review. Set `FINGERPRINT` to the value shown after **Confirmation**. Replace `example-maps` with a stable identifier and **keep it unchanged**. OpenMapX manages shared secrets and database access.

```bash
openmapx ext install openconditions \
  --confirmation "${FINGERPRINT:?Set the reviewed fingerprint}" \
  --set instanceId=example-maps
```

Check that `openconditions-ingest` and `openconditions-contributions-api` start and the `openconditions` and `crowd-reports` integrations load. The host refreshes a running Data Manager when a road conditions endpoint or credential changes. Wait for the command to finish before starting a data job. If it stops early, [recover the extension](../administration/community-extensions.md#preview-admission-and-failures).

### Check the feeds

1. Open **Admin → System → Services → openconditions-ingest**. Find the variables for feed keys under **Credentials** and other options under **Configuration**.
2. Run `chmod 600 infra/docker/.env` and set the variables in [the private file](../install/managing-services.md#configuring-a-service). Run `openmapx services update openconditions-ingest` on the host.
3. Check `openmapx services logs openconditions-ingest --tail 100` and look for a known observation in the feed's coverage. Verify [OSM query access](./osm-data-queries.md#openconditions) if the feed needs map data.

Heavy ingestion and federation are optional. For traffic-flow tiles also configure [Martin](./map-tiles.md#martin-overlays). Without a flow tile provider, Martin can be healthy while the layer stays empty.

## Read public data from another server

Choose a trusted public HTTPS API and review its terms. Keep the path prefix, such as `/api`, and omit credentials, query parameters and fragments. The extension keeps the local operator token private.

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

In **Admin → Settings → Data use**, add the entry below to **Remote extension operations** and save. Preserve existing entries for other integrations. The example uses version `0.12.0`. Check the installed version and permitted operations before saving. Keep tokens out of the declaration.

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

</details>

### Approve and verify requests

Saving the declaration grants no access. Under **Approved source IDs**, review the server, path prefix and operations.

1. Select `remote.openconditions.discover` and save. If **Local queries only** is on, [review all recipients](../administration/integrations-administration.md#keep-queries-local) before turning it off separately.
2. Wait for discovery to retry, then refresh **Data use**. Approve `remote.openconditions.query` only if this server may receive map areas, filters and record IDs. Approve `remote.openconditions.health` separately for status checks. Listed sources supply attribution and receive no automatic network access.
3. Find an observation in the server's coverage and check its credits.

Setting `remoteEndpoint` leaves local services running. Reads use the remote server even if it goes down. Clear the setting to return to local ingest. Without either source the integration shows **Unconfigured**, makes no requests and registers no providers.

After changing the installation, endpoint or configuration, review and approve the new destination and operations again. Remove the selections to stop requests. Removing the declaration also revokes access. Saving `[]` removes declarations for **all** integrations.

## Update or reinstall OpenConditions

Keep your database and instance ID when updating from 0.11.0 to 0.12.0. Ingest runs the migrations at startup. Allow time for the review queue index to build, as writes to situations wait until it finishes.

If you run federation, remove any `protocolVersion` or `protocolVersions` settings in the actor capabilities that conflict with protocol 0.3 before updating. Conflicting settings prevent startup. If you use a registry, [back up its cache separately](https://github.com/OpenConditions/openconditions/blob/v0.12.0/docs/federation-onboarding.md#restoring-or-moving-the-database). Before connecting peers, [check for records whose IDs changed](https://github.com/OpenConditions/openconditions/blob/v0.12.0/docs/release-notes/federation-identity.md#check-changed-ids-after-ingest). Partial feeds can retain duplicates.

An update keeps your service selections and secrets. Both contributions and federation require a healthy primary ingest service. A reinstall applies the defaults again. For a remote-only reinstall, repeat both skip flags on both commands.

See [Using OpenConditions with OpenMapX](https://github.com/OpenConditions/openconditions#using-openconditions-with-openmapx) for feed selection, licensing, regional graph coverage, reporting and federation.
