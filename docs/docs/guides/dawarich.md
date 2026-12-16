---
title: Host location history with Dawarich
description: Provision the optional Dawarich services, test single sign-on and protect location data during backup and recovery.
---

# Host location history with Dawarich

[Dawarich](https://dawarich.app/) stores location history. OpenMapX reads a day of that history through its API. If users already have a compatible Dawarich account, they can [connect their personal timeline](../features/personal-timeline.md) without a new service. The external operator then controls availability, privacy and backups.

The optional managed installation adds the Dawarich web app, a Sidekiq background worker, a dedicated PostGIS database and a private Redis queue. Only the app has a public route. Allow for their combined 8.5 GiB default memory limits, plus storage for points, attachments, imports and backups. Measure a small test import before adding users.

Check the reverse geocoding service and its terms before recording locations. The managed default `STORE_GEODATA=true` can send coordinates to Dawarich's configured geocoder.

## Deploy managed Dawarich {/* #deploying-managed-dawarich */}

1. Point `timeline.<DOMAIN>` to the OpenMapX server. For bundled Traefik, ensure TCP ports 80 and 443 reach it. For an [external proxy](../install/managing-services.md#behind-an-existing-reverse-proxy), route the hostname without a path prefix.
2. Open **Admin → System → Services → Dawarich Timeline**. Under **Managed Dawarich setup**, enter a different public hostname if needed and choose **Provision/reconcile**. This creates the sign-in client and shared secrets. Resolve conflicts before starting containers.
3. On the host, run `openmapx services enable dawarich-app`. Check [the service selection](../install/managing-services.md#service-selection) with `openmapx services selected`. Its dependencies bring in the rest of the bundle.
4. In **System → Deployment → Compose and host recovery**, review the preview and choose **Generate configuration**. Wait for the job to finish in **Activity** so that the new selection takes effect.
5. On the host, run `openmapx services start dawarich-app dawarich-sidekiq`. The configuration generated in step 4 carries the newly provisioned database and vault values. Check that the reminder to apply changes clears and all four services are running.
6. Open the public timeline URL and choose **Sign in with OpenMapX**. Test both a signed-out browser and an existing OpenMapX session. Keep a working local Dawarich administrator login until you have tested account linking and recovery.

OpenID Connect (OIDC) sends the user's stable ID, name and email to Dawarich. The issuer is `https://<DOMAIN>/api/auth` and the callback is `/users/auth/openid_connect/callback` on the timeline hostname. A first sign-in can create a Dawarich account. An existing account with the same email may require explicit linking. Local email registration is disabled by default, but existing local accounts can still sign in. Check Dawarich's own registration settings for overrides.

## Connect and verify a timeline {/* #connecting-dawarich-to-openmapx */}

Browser sign-in and API access are separate. Each user needs a [personal Dawarich API key](../features/personal-timeline.md) for OpenMapX. OpenMapX stores it encrypted and retrieves day data through the server. An external instance needs a supported HTTPS origin. `OPENMAPX_DAWARICH_PRIVATE_HOSTS` allows specific private DNS names without relaxing the other origin checks. Limit it to trusted destinations.

Tracking apps send data directly to Dawarich. Follow its [tracking instructions](https://dawarich.app/docs/getting-started/track-your-location/) for mobile clients or [import instructions](https://dawarich.app/docs/getting-started/import-existing-data/) for existing data. Keep credentials and URLs containing keys out of proxy logs, screenshots and support requests. The watched import path `/var/app/tmp/imports/watched` is inside the container on the `openmapx-dawarich-watched` volume.

Check one test point in Dawarich, then open **Your timeline** in OpenMapX for the same day. Compare the source account's time zone if the day looks empty. OpenMapX excludes timeline responses from shared and offline caches. Check that any external proxy honors private, no-store responses. On shared devices, sign out of both applications.

## Troubleshooting and recovery

```bash
openmapx services status dawarich-app
openmapx services logs dawarich-app --tail 200
openmapx services logs dawarich-sidekiq --tail 200
```

If the managed source is unavailable, check selection, provisioning, health and whether both app and worker received the active settings. For an interrupted OIDC rotation, restore vault access and use **Provision/reconcile**. Wait for the recovery marker to clear before applying both services. Rotation invalidates the previous OIDC secret immediately.

For database or Rails credential conflicts, stop the whole bundle and recover the matching secrets together. Independent credential edits can leave the app, worker and database unable to communicate. Do not generate replacements for missing encryption keys.

### Backup and restore

A [backup](../administration/backup-and-restore.md) of the enabled managed bundle includes the `dawarich-postgis` database dump and `dawarich-app` public, watched and storage volumes. It excludes Dawarich Redis. Protect off-host copies, the OpenMapX sign-in and connection records and the keys needed to decrypt them. These backups can contain complete location histories.

Before restoring, isolate the instance, match service versions, check pending data erasures and follow the backup guide. Stop both `dawarich-sidekiq` and `dawarich-app` to prevent writes. Restore the database and app volumes from the same verified snapshot. Check all four services, sign-in and a synthetic point before allowing users back.

### Disconnect or retire the service

For [privacy requests](../administration/data-subject-requests.md#operator-held-sources), use Dawarich’s own export for the verified account. OpenMapX exports the connection record separately.

Disconnecting removes the OpenMapX connection and key. Source history remains in Dawarich until removed through its account or import tools or the managed privacy process. Backups have separate retention.

To stop collection without deleting data, stop all four services, deselect `dawarich-app` and check that none remain independently selected. Preserve the volumes until you have verified a backup and identified which data may be removed. Avoid `compose down --volumes`, which can delete unrelated services' data.
