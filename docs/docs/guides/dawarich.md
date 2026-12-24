---
title: Host location history with Dawarich
description: Provision the optional Dawarich services, test single sign-on and protect location data during backup and recovery.
---

# Host location history with Dawarich

[Dawarich](https://dawarich.app/) stores location history. OpenMapX reads a day of that history through its API. If users already have a compatible Dawarich account, they can [connect their personal timeline](../features/personal-timeline.md) without a new service. The external operator then controls availability, privacy and backups.

The optional managed installation adds the Dawarich web app, a Sidekiq background worker, a dedicated PostGIS database and a private Redis queue. Only the app has a public route. Allow for their combined 8.5 GiB default memory limits, plus storage for points, attachments, imports and backups. Measure a small test import before adding users.

Check the reverse geocoding service and its terms before recording locations. The managed default `STORE_GEODATA=true` can send coordinates to Dawarich's configured geocoder.

## Deploy managed Dawarich {/* #deploying-managed-dawarich */}

Point `timeline.<DOMAIN>` to the OpenMapX server. For bundled Traefik, ensure TCP ports 80 and 443 reach it. For an [external proxy](../install/managing-services.md#behind-an-existing-reverse-proxy), route the hostname without a path prefix. Check that OpenMapX already serves HTTPS at `https://<DOMAIN>`.

### Register the sign-in client

On a trusted host, use an authenticated administrator session that meets the instance's sign-in policy. Keep session cookies and responses in a private temporary directory outside the project. Set `umask 077` before saving anything. The examples use a curl cookie file named `session.cookies`. Never include the cookie or secret in a command argument, shared logs or support requests. Replace `example.org` throughout with your OpenMapX hostname.

First check for an existing client. If the list already contains `openmapx-managed-dawarich`, verify the callback and use [secret rotation](#rotate-the-sign-in-secret) if needed. OpenMapX requires exactly one matching client.

```bash
origin=https://example.org
curl -fsS -b session.cookies -H "Origin: $origin" \
  "$origin/api/auth/oauth2/get-clients" -o clients.json
```

For a new installation, save this request as `client.json` and register it once.

```json
{
  "client_name": "OpenMapX Managed Dawarich",
  "client_uri": "https://timeline.example.org",
  "software_id": "openmapx-managed-dawarich",
  "software_version": "1.25.0",
  "redirect_uris": ["https://timeline.example.org/users/auth/openid_connect/callback"],
  "token_endpoint_auth_method": "client_secret_basic",
  "grant_types": ["authorization_code"],
  "response_types": ["code"],
  "scope": "openid profile email",
  "application_type": "web"
}
```

```bash
curl -fsS -b session.cookies -H "Origin: $origin" --json @client.json \
  "$origin/api/auth/oauth2/create-client" -o registered.json
```

### Configure and start the services

Run `chmod 600 infra/docker/.env` from the instance directory before adding secrets. Copy `client_id` and the one-time `client_secret` from the protected response to the matching variables below in `infra/docker/.env`. Generate independent random values for the database password and Rails secret, for example with a password manager using 32 and 64 random bytes respectively, encoded as hex. Replace every placeholder. Repeat each value exactly where shown.

```dotenv
SERVICE_DAWARICH_APP_OIDC_CLIENT_ID=<client-id>
SERVICE_DAWARICH_SIDEKIQ_OIDC_CLIENT_ID=<client-id>
SERVICE_DAWARICH_APP_OIDC_CLIENT_SECRET=<client-secret>
SERVICE_DAWARICH_SIDEKIQ_OIDC_CLIENT_SECRET=<client-secret>
SERVICE_DAWARICH_APP_SECRET_KEY_BASE=<rails-secret>
SERVICE_DAWARICH_SIDEKIQ_SECRET_KEY_BASE=<rails-secret>
SERVICE_DAWARICH_APP_DATABASE_PASSWORD=<database-password>
SERVICE_DAWARICH_SIDEKIQ_DATABASE_PASSWORD=<database-password>
SERVICE_DAWARICH_POSTGIS_POSTGRES_PASSWORD=<database-password>
```

Keep a secure recovery copy. Delete the temporary cookie and response files and sign out of the administrator session. From the instance directory, enable the bundle, check the selection and start the services. Include the API so it picks up the selection and client ID.

```bash
openmapx services enable dawarich-app
openmapx services selected
openmapx services start api dawarich-app dawarich-sidekiq
```

Check all four Dawarich services in **System → Services**. Open the public timeline URL, choose **Sign in with OpenMapX** and review the consent request. Test both a signed-out browser and an existing OpenMapX session. Keep a working local Dawarich administrator login until you have tested account linking and recovery.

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

If the managed source is unavailable, check selection, health, the registered client and callback, and whether both app and worker received the active settings.

### Rotate the sign-in secret

Schedule a sign-in interruption. Rotation invalidates the previous OIDC secret immediately. Use the same private directory precautions, administrator session and `origin` as for registration. Save `{"client_id":"<client-id>"}` in `rotate.json` with the current client ID, then run this command once.

```bash
curl -fsS -b session.cookies -H "Origin: $origin" --json @rotate.json \
  "$origin/api/auth/oauth2/client/rotate-secret" -o rotated.json
```

Set both `OIDC_CLIENT_SECRET` variables above to the returned `client_secret` and run `openmapx services update dawarich-app dawarich-sidekiq` to recreate both containers with the new secret. Test sign-in again, update the protected recovery copy, delete the temporary files and sign out. If interrupted, apply the new secret to both services. If the response was lost, rotate again with the same client ID.

For database or Rails credential conflicts, stop the whole bundle and recover the matching secrets together. Independent credential edits can leave the app, worker and database unable to communicate. Do not generate replacements for missing encryption keys.

### Backup and restore

A [backup](../administration/backup-and-restore.md) of the enabled managed bundle includes the `dawarich-postgis` database dump and `dawarich-app` public, watched and storage volumes. It excludes Dawarich Redis. Protect off-host copies, the OpenMapX sign-in and connection records and the keys needed to decrypt them. These backups can contain complete location histories.

Before restoring, isolate the instance, match service versions, check pending data erasures and follow the backup guide. Stop both `dawarich-sidekiq` and `dawarich-app` to prevent writes. Restore the database and app volumes from the same verified snapshot. Check all four services, sign-in and a synthetic point before allowing users back.

### Disconnect or retire the service

For [privacy requests](../administration/data-subject-requests.md#operator-held-sources), use Dawarich’s own export for the verified account. OpenMapX exports the connection record separately.

Disconnecting removes the OpenMapX connection and key. Source history remains in Dawarich until removed through its account or import tools or the managed privacy process. Backups have separate retention.

To stop collection without deleting data, stop all four services, deselect `dawarich-app` and check that none remain independently selected. Preserve the volumes until you have verified a backup and identified which data may be removed. Avoid `compose down --volumes --yes`, which can delete unrelated services' data.
