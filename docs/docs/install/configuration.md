---
title: Configuration reference
description: Find the setting that controls a deployment, apply host overrides and protect the files needed to recover an instance.
---

# Configuration reference

For a new instance, follow [Install OpenMapX](./getting-started.md). To change an existing instance, first check where the value comes from.

| To change                                     | Where to start                                                                            |
| --------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Domain, certificate contact or default region | [Deployment file on the host](#deployment-settings)                                       |
| Release selector                              | [`OPENMAPX_RELEASE` on the host](#changing-release-selection)                             |
| Backup age limit                              | [Set the age limit on the host](../administration/backup-and-restore.md#count-retention)  |
| Backup schedule and copy limits               | [Set the schedule on the host](../administration/backup-and-restore.md#scheduled-backups) |
| Backup encryption keys                        | [Set public recipients on the host](../administration/backup-and-restore.md#encryption)   |
| Memory, CPU or a service-specific option      | [Host settings for a service](./managing-services.md#configuring-a-service)               |
| Provider order, endpoint or API key           | [Integrations](../administration/integrations-administration.md#the-config-cascade)       |
| Sign-in, email, map, data use or alerts       | **Settings**                                                                              |
| Operator details and retention disclosures    | [Privacy setup](../administration/data-subject-requests.md#initial-setup)                 |

## Apply a host setting {/* #settings-and-their-variables */}

Edit the existing `infra/docker/.env` as the deployment account. Keep it private (`chmod 600 infra/docker/.env`). It must be a regular file owned by that account, with a single link and no other writers. Do not copy the [annotated example](https://github.com/OpenMapX/openmapx/blob/main/infra/docker/.env.example) over an initialized file. Use the example from your version to look up less common options, including resource limits, schedules and rate limits.

For ordinary **Settings**, a nonempty environment variable overrides the saved value, which overrides the default. Booleans accept `true`, `false`, `1` or `0`. Invalid environment values can prevent API startup. Remove an override to make the saved value effective again. Change [deployment settings](#deployment-settings) on the host.

Compose reads the deployment file for stack variables. A value exported in your shell can affect a CLI command without reaching a container. The API receives the inputs declared in its [service manifest](https://github.com/OpenMapX/openmapx/blob/main/services/api/service.json) and the [overrides below](#per-integration-and-per-service-overrides). Adding another name to the file does not expose it to API code. Installed backend extensions run inside the API and can read its environment. Install only extensions you trust with those credentials.

Run `openmapx check`, then apply the change to each affected service. For example, after changing SMTP settings, run the following from the instance directory.

```bash
openmapx services start api
openmapx services status
```

`services restart` keeps the existing container environment. Check the effective setting in Admin and test the feature.

### Per-integration and per-service overrides

Use **Integrations → Bulk Configure → Environment Variables** to get exact names for installed integrations. Pin only the fields you need. For example, `INTEGRATION_GEOCODING_PROVIDER_ORDER=geocoding-photon` selects the Photon Geocoding integration. Check [which engine receives the query](../guides/geocoders.md#choosing-between-photon-and-tachyon) before relying on local search.

The API receives `INTEGRATION_<ID>_ENABLED` and the settings and credentials declared by each built-in or installed integration. A prefix alone does not grant access. Reapply the API environment after installing an integration or updating its fields if you use these overrides.

The API also receives declared nonsecret `SERVICE_` overrides. Credentials declared in a service schema go to the consuming container as [mounted files](#generated-secret-files-and-recovery). Service settings use `SERVICE_<ID>_<KEY>`, for example `SERVICE_VALHALLA_BUILD_ELEVATION=false`. Check the service's **Configuration** for which changes require a rebuild. A nonempty `OPENMAPX_ENABLED_SERVICES` overrides the [service selection saved on the host](./managing-services.md#service-selection).

### Private feed mirrors and place details

Leave `OPENMAPX_ALLOW_PRIVATE_FEED_HOSTS` empty unless you run a trusted feed mirror on a private network. Enter comma-separated hostnames without schemes, ports or paths. For example, `OPENMAPX_ALLOW_PRIVATE_FEED_HOSTS=feeds.example.org,bikes.example.org` lets feed requests to those names reach private addresses. Prefer exact names. A pattern such as `*.example.org` extends this permission to subdomains.

The list applies to feed clients that use it in both the API (including GOFS) and Data Manager (including GBFS catalogue downloads). It does not change the [Dawarich](../guides/dawarich.md) or extension catalogue checks. Review the list for both processes. Run `openmapx services start api`, then [apply the change to Data Manager](./managing-services.md#configuring-a-service) with `openmapx services start data-manager` and `openmapx system converge`. A start alone leaves a running Data Manager unchanged.

`OPENMAPX_PLACE_ENRICH_CONCURRENCY` limits how many distinct places the API enriches at once. The default is `8`. Use a smaller positive integer to reduce peak memory use, then run `openmapx services start api`.

## Initial provider choices

Use `openmapx init . --guided` during [installation](./getting-started.md#2-configure-the-instance) or pass [setup flags](../developer/cli-reference.md#init). Press Enter to defer the map, search or routing. The wizard shows the settings before you confirm. On an existing instance, [change the host settings](#settings-and-their-variables) or [configure providers in Admin](../administration/integrations-administration.md).

- **Map**. `openfreemap` allows visitors' browsers to request tiles and fonts from OpenFreeMap. The provider sees their IP addresses and the areas they view. `local` enables **Local queries only**. [Prepare local tiles](../guides/map-tiles.md) before opening the map. Downloads and updates can still use the network.
- **Search**. A two-letter country code asks GitHub Container Registry for catalogue metadata. GitHub sees the host IP and which indexes you download. Check the initial space and update estimate. If you accept the download, setup installs the country's addresses and worldwide towns and selects Tachyon. If you decline, [add the indexes later](../guides/geocoders.md#prepare-a-country-index).
- **Routing**. `local` selects Valhalla. Enter a region such as `europe/andorra` to authorize that extract and set the default. [Build the graph](../guides/routing-engines.md#valhalla) after startup.
- **Famous places**. Answer `y` to [download landmark names](#notable-places-for-search) from Wikidata through `qlever.dev` at startup and monthly. The service sees your server's IP and domain, never search terms. The default is yes unless local queries are required.
- **Online services**. Press Enter to switch on a recommended set of free services that need no account, such as weather, photos, reviews and tides. Your server asks them, so they never see visitors' addresses. The wizard lists who receives what. Answer `choose` to decide one by one or `none` to leave them off. Each has its own switch in **Admin → Integrations** afterwards. The choice is stored in `OPENMAPX_ONLINE_INTEGRATIONS`, and a switch in Admin wins over it.

For either search or routing, `hosted` selects `api.overpass.ch`. [Photon](../guides/geocoders.md#hosted-search) sends text and location bias. [Valhalla](../guides/routing-engines.md#engine-request-budgets) sends waypoints and route options. Each requires a paid plan and a separate key, which you save in Admin. Keep keys out of command arguments. Neither option works with **Local queries only**.

Check the [regional permissions](#regional-defaults) before importing. Provider setup through the launcher leaves both allowlists empty unless you entered a routing region, which fills only `OPENMAPX_ALLOWED_REGIONS`. Choosing a search country grants no import permissions. When you run the CLI directly from source, existing lists in its environment limit the choices and carry over to `.env`.

### Resume an interrupted index download

If setup already created `infra/docker/.env`, keep it. You can finish setting up the map without the index. Check `openmapx control status` and `openmapx data tachyon status`. If Tachyon is busy, [check the operation](./upgrading.md#operations-whose-outcome-is-unknown) before retrying.

For `Unrecognized Tachyon sources`, [build the affected index locally](../guides/geocoders.md#prepare-a-country-index). For an interrupted transfer, specify the same country and `world` explicitly. **Omitting the codes on a fresh instance requests the whole catalogue.** For Andorra, run these commands from the instance directory, stopping if the download fails.

```bash
openmapx data tachyon download ad world
openmapx services enable tachyon
```

After startup, verify the loaded indexes with `openmapx check`.

## Deployment settings

On a self-hosted instance, **System → Deployment** shows the selected services and the domain, certificate contact and default region the running API sees. Change `DOMAIN`, `ACME_EMAIL` or `OPENMAPX_REGION` in `infra/docker/.env`. Before changing the domain, follow the sign-in checks below.

From the instance directory, render the configuration and bring running services into line with it.

```bash
openmapx compose render
openmapx system converge
openmapx services status
```

Convergence leaves stopped services stopped. If Data Manager still differs after other services have been recreated, run `openmapx system converge` again. Check the values in **System → Deployment**.

### Changing the domain

`DOMAIN` sets the public hostname, routing, authentication origin, passkey domain and default outbound contact identity. Its fallback is `localhost`. Set `ACME_EMAIL` to a monitored address for certificate notices.

1. Prepare [DNS and TLS](./requirements.md#network). Update the [OAuth callbacks](#redirect-urls). Passkeys for the old domain may stop working. Keep host access and an alternative login available.
2. Test a fresh password sign-in with the account’s required second factor. A passkey or OAuth sign-in alone may leave you locked out after the move.
3. Set `DOMAIN` to the new hostname and run the [deployment commands](#deployment-settings). Reconnect at the new address, test sign-in and the map, then register passkeys as needed.

If a command loses contact with the host, check `openmapx control status` before retrying. Follow [recovery for an uncertain outcome](./upgrading.md#operations-whose-outcome-is-unknown) if the operation cannot finish.

### Changing release selection

Set `OPENMAPX_RELEASE` in `infra/docker/.env` on the host. It accepts `stable` (default), `preview` for named prereleases, `main` for development builds, an exact version including `v`, a release manifest digest (`sha256:` and 64 hex digits) or `local` for local builds. An empty channel fails without switching tracks. The trusted manifest repository is `OPENMAPX_RELEASE_MANIFEST_REPOSITORY`, normally `ghcr.io/openmapx/release-manifest`.

Run `openmapx compose release --status` to see the applied pins and `openmapx update check` to check the new selection. The [host timer](../administration/monitoring.md#set-up-the-watchdog-timer) publishes the result to Admin. Changing the selector leaves the current images in place until you [apply an update](./upgrading.md). Selecting a channel behind your version waits for a newer release. Set `UPDATES_AUTOMATIC_CHECK` to `false` to disable the daily registry request. You can still run the check manually.

#### Clear the release pin

Only in a source checkout, `pnpm openmapx compose release --clear` renders without pins. The launcher needs pins to choose its CLI. Clearing can be refused while Data Manager uses the pinned image and leaves running containers unchanged. To restore the preceding configuration, follow [rollback](./upgrading.md#rolling-back).

### Regional defaults

`OPENMAPX_REGION` sets the default for subsequent data operations, for example `europe/monaco`. An explicit command argument overrides it. It is also the region that data jobs in Admin may use. Individual builds can use `OSRM_REGION`, `OTP_REGION`, `MOTIS_REGION`, `PELIAS_REGION`, `TILESERVER_REGION` or `OVERPASS_REGION`. Check `PHOTON_REGION` before enabling Photon. Its default is `planet`.

To let administrators use other regions, list all of them in `OPENMAPX_ALLOWED_REGIONS`, separated by commas. Without this setting and without `OPENMAPX_REGION`, only `europe/germany` is allowed. **Refresh source data** also needs each timetable country in `OPENMAPX_ALLOWED_COUNTRIES`, for example `AT,CH`. This list does not follow the region. Without it, only `DE` is allowed. The timetable selection of [regional MOTIS](../guides/transit-engines.md#self-hosting-motis) must include the country too. An empty list allows nothing. [Guided setup](./getting-started.md#2-configure-the-instance) writes both lists. They do not limit commands on the host. After a change, run the [deployment commands](#deployment-settings).

`OSM_REFRESH_CRON` downloads the street extract for this region on a schedule. It is off by default. Check [which services follow and which need a build](./preparing-data.md#refresh-the-extract-on-a-schedule) before turning it on.

## Data paths

All paths below are relative to the instance directory. `openmapx init` sets `OPENMAPX_HOST_DIR` to its absolute host path and `UID` and `GID` to its owner's IDs. Run stack commands as that [non-root owner](./requirements.md#host-access).

| Path                                             | Contents                                                                             |
| ------------------------------------------------ | ------------------------------------------------------------------------------------ |
| `infra/docker/.env`                              | Host settings, including the database and authentication secrets                     |
| `infra/docker/secrets/`                          | Generated keys, passwords and caller tokens                                          |
| `infra/docker/state/host/configuration/current/` | Applied configuration and generated Compose files. Edit the source settings instead. |
| `infra/docker/state/api/erasure/`                | Erasure journal for [restore replay](../administration/backup-and-restore.md)        |
| `infra/docker/state/api/runtime/`                | [Safe mode](../administration/safe-mode.md) and API crash tracking                   |
| `infra/docker/data/`                             | Downloads, prepared indexes and other dataset files                                  |
| `infra/docker/backups/`                          | Local backup directories and manifests                                               |

The database and other services also use Docker volumes. Copying the directory alone misses those. A selected-service backup omits the recovery kit. Take a verified [instance backup](../administration/backup-and-restore.md#what-gets-backed-up) and protect the latest erasure journal separately.

### Generated secret files and recovery

Set unique values for `POSTGRES_PASSWORD` (at least 24 characters, different from the username) and `BETTER_AUTH_SECRET` (at least 32 characters). Generate each with `openssl rand -hex 32`. The first protects the PostgreSQL superuser. The second signs sessions and protects linked OAuth tokens. Changing it can require users to reconnect accounts. Editing the password in the file alone cannot change an initialized database password.

For service-specific credentials, set the variables listed under [**Credentials**](./managing-services.md) in the private `infra/docker/.env` file. `openmapx compose render` generates missing platform credentials and the API's `secrets-key`. It mounts the key into the API via `OPENMAPX_SECRETS_KEY_FILE`. Do not set `OPENMAPX_SECRETS_KEY` beside it. Losing or replacing that file makes stored integration, timeline and secret settings unreadable. Recover the original key from protected recovery material. Never regenerate the secrets directory to fix a login problem.

### Data-manager caller tokens

The files `data-manager-api-token` and `data-manager-host-cli-token` must contain different values. The API token has limited permissions. A `403` on a host-only operation can indicate the wrong caller. The host CLI token has full access. Check file ownership and mounts before considering rotation. Keep Data Manager's loopback port private.

### Database roles

Use the owning role when inspecting application data. A superuser session can run code owned by a less privileged role, including triggers and expressions. For work that requires a superuser, restrict the search path to `pg_catalog, extensions` and avoid reading or changing application objects in that session.

| Role                    | Access                                                                                                                                  |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `openmapx_api`          | Owns `public` and migration-created tables, including the Data Manager tables. Runs migrations.                                         |
| `openmapx_data_manager` | Changes Data Manager tables and its index schemas, reads migration history and has no access to accounts, saved settings or admin jobs. |
| `openmapx_tiles`        | Reads through [Martin's tile functions](../guides/map-tiles.md#martin-overlays). Cannot create objects.                                 |

PostGIS provisions the roles at startup. The API and Data Manager use distinct files, `postgres-api-password` and `postgres-data-manager-password`. Data Manager waits up to five minutes for the expected API migrations. If startup reports a version mismatch, check the API and release pins before changing permissions.

Only the API searches `public`. The superuser owns `extensions`, which contains PostGIS, `pg_trgm`, `fuzzystrmatch` and `btree_gist`. Restrictions on object creation prevent Data Manager from installing functions that run as the API. The reverse boundary is weaker because the API owns the Data Manager tables. Keep the built-in grants and use [managed restores](../administration/backup-and-restore.md#restoring), which load objects under their respective roles.

## Network and client limits

- For an existing Traefik, set `OPENMAPX_PROXY_NETWORK`, `OPENMAPX_PROXY_ENTRYPOINT` and `OPENMAPX_PROXY_CERT_RESOLVER` as described in [reverse proxy setup](./managing-services.md#behind-an-existing-reverse-proxy). Limit `TRUST_PROXY_RANGES` to actual proxies. Forwarded addresses affect rate limits and audit records.
- To move a loopback port, use `<SERVICE>_HOST_PORT`, for example `DATA_MANAGER_HOST_PORT=14000`. For multiple ports use `<SERVICE>_HOST_PORT_<CONTAINER_PORT>`. Leave the API's internal `DATA_MANAGER_URL` alone.
- `OPENMAPX_EXTENSIONS_SUBNET` defaults to `10.231.0.0/24`. On collision choose a private IPv4 network address from `/16` to `/28` outside `172.17.0.0/16`. The API never trusts forwarding headers from this network. Keep it out of the trusted ranges. Applying the change recreates the network and attached services.

For HTTP `429` errors, check the client IP at the proxy before raising budgets. `RATE_LIMIT_<TIER>_MAX` and `RATE_LIMIT_<TIER>_WINDOW_MS` set requests per client per window. The standard windows are one minute for `PUBLIC`, `TILE`, `EXPENSIVE`, `ROUTING`, `TYPEAHEAD`, `AUTH`, `UNMATCHED` and `INTEGRATION_INGRESS`. Image proxy and offline archive limits also count bytes and concurrent streams. Each process has its own counters. Set site-wide traffic limits at the proxy.

## Email

Set a sender in **Settings → Email** (`EMAIL_FROM_ADDRESS`). OpenMapX selects the first configured provider in this order.

1. EmailLabs with `EMAILLABS_APP_KEY`, `EMAILLABS_SECRET_KEY` and `EMAILLABS_SMTP_ACCOUNT`.
2. Lettermint with `LETTERMINT_API_TOKEN`.
3. SMTP with `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD` and `SMTP_SECURITY`. Use `starttls` (default, port 587) or `tls` (port 465). `none` sends unencrypted. Leave `SMTP_USER` empty for a relay that accepts mail without a login.

Save the fields together, then choose **Test saved settings** to send a message to your account. The test ignores unsaved edits. SMTP testing requires an explicit host. Check for a higher-priority provider or host override if your changes have no effect. Set `LEGAL_EMAIL_PROVIDER_NAME`, `LEGAL_EMAIL_PROVIDER_COUNTRY`, `LEGAL_EMAIL_PROVIDER_PRIVACY_URL` and `LEGAL_EMAIL_PROVIDER_TRANSFER` for SMTP disclosures.

New accounts must verify their email address by default. `AUTH_EMAIL_VERIFICATION_REQUIRED` takes effect only after an administrator [activates the authentication policy](../administration/users-and-access.md#effective-authentication-policy).

Sign-up verification, resends, password resets and email-change codes share a limit of ten messages per mailbox per hour. Case and common address aliases count together. Responses hide whether the mailbox exists or reached the limit. Test mail, administrator invitations and privacy requests are separate. If Valkey is unavailable, the API can send uncounted messages and logs a warning. IP limits still apply.

## Sign-in and app links

### Redirect URLs

Register the exact public callback for each provider, replacing `maps.example.org`. Set the corresponding ID and secret together. OpenMapX offers a provider for sign-in only when both are set.

| Provider                                                           | Callback and credentials                                                                                        |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| [OpenStreetMap](https://www.openstreetmap.org/oauth2/applications) | `https://maps.example.org/api/auth/callback/openstreetmap` with `OSM_CLIENT_ID` and `OSM_CLIENT_SECRET`         |
| [Mapillary](https://www.mapillary.com/dashboard/developers)        | `https://maps.example.org/api/auth/callback/mapillary` with `MAPILLARY_CLIENT_ID` and `MAPILLARY_CLIENT_SECRET` |

For a standalone development API use its `BETTER_AUTH_URL`, typically `http://127.0.0.1:3001`, as the origin. A redirect mismatch or a 404 after authorization often means the public origin or callback path is wrong.

### Mobile app links

For links and browser sign-in to open an installed app, configure **Well-Known Files** with the identities of the builds you trust. By default neither platform claims links. Incomplete pairs or invalid values stop the service.

- iOS requires `SERVICE_WELL_KNOWN_MOBILE_APPLE_TEAM_ID` and `SERVICE_WELL_KNOWN_MOBILE_IOS_BUNDLE_IDS`.
- Android requires `SERVICE_WELL_KNOWN_MOBILE_ANDROID_PACKAGES` and `SERVICE_WELL_KNOWN_MOBILE_ANDROID_CERT_SHA256`.

Use comma-separated lists for bundle IDs, packages and colon-separated SHA-256 fingerprints. Development builds use separate identifiers and certificates. [Verify both association files](../developer/mobile-store-operations.md#verified-links).

### OpenStreetMap contributions

[Public edits and notes](../features/osm-contributions.md) are off by default. Configure both OpenStreetMap OAuth credentials and register `openid`, `read_prefs`, `write_api` and `write_notes`. Sign-in needs the first two. If sign-in works but contributing returns `invalid_scope`, check the write permissions.

Set `OSM_CONTRIBUTIONS_ENABLED=true` to offer contributions. `OSM_DIRECT_EDITING_ENABLED=true` also permits changes to existing elements. Disabling direct writes never converts a pending edit to a public note. Check `features.osmContributions` in `/api/capabilities` for availability of the feature. This field does not disclose write access.

For tests use a separate OAuth app and test accounts on the development instance. Accept its Contributor Terms and change all three origins together. A mix of production and development origins prevents startup. Do not test against the live map.

```dotenv
OSM_API_URL=https://master.apis.dev.openstreetmap.org
OSM_WEB_URL=https://master.apis.dev.openstreetmap.org
OSM_DISCOVERY_URL=https://master.apis.dev.openstreetmap.org/.well-known/openid-configuration
```

## Map and search

### Map style and tiles {/* #map-style--tiles */}

For hosted vectors set `BASEMAP_PROVIDER` to `openfreemap` or choose it in Admin. OpenFreeMap receives the visitor’s IP address and viewed area. Local tiles take priority. Select imagery separately with `BASEMAP_IMAGERY` (`off`, `operator` or `maptiler`). Configure `OPERATOR_IMAGERY` for local files. MapTiler also requires `MAPTILER_API_KEY` and a written agreement, because your server forwards the images. See [map tiles and attribution](../guides/map-tiles.md).

### Use an engine on another machine {/* #backend-endpoint-overrides */}

For example, you can run Photon on the OpenMapX host and send driving directions to a separate OSRM server. The remote instance replaces the local one for that integration. OpenMapX does not copy data or manage the other machine.

1. Make the engine reachable from the API container. Use HTTPS with a certificate the API trusts. Plain HTTP is accepted only for `localhost`, loopback addresses and literal private IP addresses (RFC 1918 or IPv6 unique local). Use HTTPS even on a LAN to protect queries and credentials. A DNS name such as `router.lan` requires HTTPS.
2. [Remove the local selection and apply the change](../administration/integrations-administration.md#the-config-cascade) for that engine. An enabled local service takes priority. For Photon, also check [Tachyon and the preferred local geocoder](../guides/geocoders.md#choosing-between-photon-and-tachyon).
3. In **Admin → Integrations**, open **OSRM Routing → Configuration** and enter the base URL, for example `https://router.example.org`. Leave credentials out of the URL. If the server requires authentication, open **Credentials → Endpoint authorization** and enter the full header value, for example `Bearer YOUR_TOKEN`. Use a separate token for each integration. Remove the old credential before changing servers.
4. Open **Health** and check the endpoint source. A local service wins over the integration setting, then the operator environment and finally the default where one exists. Choose **Run check** if available to replace the last scheduled result with a new one. Include the integration in the provider order and try a real query in its region. If it fails, verify the certificate, proxy path and token from the API network.

The same steps apply to Valhalla, BRouter, OpenTripPlanner, Nominatim, Photon and Pelias. Configure each integration separately, including the Geocoding integration’s Nominatim place lookup. Geocoding has no health probe for its Nominatim credential. Verify it by opening a place that needs a Nominatim lookup.

The header goes only to the configured engine origin (scheme, host and port). It is stripped on a cross-origin redirect. It is never added to public defaults, managed services or a separate Transitous fallback. Point the setting directly at the final URL. Health checks with credentials refuse cross-origin redirects.

For MOTIS, use the managed service. A separate MOTIS server is unsupported. Check whether you also allow requests to [Transitous](../guides/transit-engines.md#hosted-transit).

Remote engines have unknown coverage. OpenMapX only applies the local extract boundary to managed services. Review provider order and fallback before sending queries that must stay private. Data Manager maintains traffic files and swaps transit datasets on its own host only. Remote Regol and tile server management are unsupported.

Check these destinations separately when restricting outgoing requests.

- `INTEGRATION_ROUTING_OSRM_ENDPOINT` handles OSRM routing. `OSRM_URL` handles road snapping.
- Without managed Valhalla, `VALHALLA_URL` supplies a missing routing endpoint. While **Valhalla Routing** is enabled, it also enables elevation sampling and publishes supplier notices. This sends route geometry and any `VALHALLA_API_KEY`. Use a base URL without credentials, query or fragment. Clear the key before changing servers. For [routing alone](../guides/routing-engines.md#valhalla), set the integration endpoint and leave `VALHALLA_URL` unset.
- Station lookups can use `NOMINATIM_URL`.

### OSM query engines

`OSM_QUERY_PRIMARY_ENGINE` accepts `auto`, `regol-server` or `overpass`. Set `OVERPASS_URL` to use [your own Overpass server](../guides/osm-data-queries.md#engine-order-and-public-requests) without a local engine. `OSM_QUERY_ALLOW_PUBLIC_OVERPASS` has no effect. Height queries require `VALHALLA_HEIGHT_CONTROLLED_ENDPOINT` for a remote Valhalla endpoint.

### Overture Maps POIs

`OVERTURE_ENABLED=true` refreshes regional Places for `OPENMAPX_REGION`. Without a region, the schedule stays off. After you change the region and [apply it](#deployment-settings), the next scheduled refresh replaces the imported places. Run `openmapx data overture-sync` to replace them sooner.
`OVERTURE_SYNC_CRON` defaults to Tuesday at 06:00 UTC. If another data job is running then, the refresh waits up to an hour for it to finish. `OVERTURE_CONFLATION_RETRY_CRON` retries unfinished matching every 15 minutes. A valid import can remain active while links to OpenStreetMap are incomplete. Check [import and matching status](./preparing-data.md#search-index-and-overture-places) before enabling `poi-overture` for search and `knowledge-overture` for place details.

`OVERTURE_RELEASE_RETENTION` keeps 1 to 12 snapshots (default 2) after validation and link publication. Retaining local copies can preserve data that the upstream has withdrawn. Plan for staging space and `OVERTURE_DISK_RESERVE_BYTES` (default 5 GiB) in addition to the active snapshot. For global builds use the [publication resource guide](../developer/ambient-places-publication.md#resource-sizing-and-configuration).

### Notable places for search

This Wikidata index helps search distinguish a landmark from a nearby street with the same name. [Provider setup](#initial-provider-choices) enables it unless you decline or require local queries. Use `--no-notable-places` to opt out or `--notable-places` to opt in when scripting setup. Plain `openmapx init .` skips the download.

`NOTABLE_PLACES_REFRESH_CRON=0 2 1 * *` builds a missing or outdated index at startup and refreshes it at 02:00 UTC on the first of each month. Leave the setting unset or use `off` to stop automatic downloads. For a one-time build, open **Data → Search & places → Notable places**. A failed refresh keeps the prior snapshot.

`NOTABLE_PLACES_SPARQL_URL` defaults to `https://qlever.dev/api/wikidata` and requires QLever-compatible label predicates. The service sees the server IP and `DOMAIN` as contact, but no searches. `NOTABLE_PLACES_MIN_SITELINKS` defaults to 8.

### Natural-language search

Configure `search-nlp` under **Integrations**. The default order is local Ollama, then keyword parsing. For Ollama enable `local-ai` and allow memory for the model. `LOCAL_AI_MEMORY` defaults to `8g`, `OLLAMA_KEEP_ALIVE` to `30m` and `OLLAMA_MAX_LOADED_MODELS` to `1`. A cloud model needs an entry in the ordered JSON array `INTEGRATION_SEARCH_NLP_PROVIDERS`, its credential and permission under the [search privacy policy](../features/search.md#natural-language-search).

`INTEGRATION_SEARCH_NLP_PRIVACY_MODE` accepts `strict` for local processing only, `consent` (default) to let signed-in users opt in and `open` to let signed-out visitors opt in too. `INTEGRATION_SEARCH_NLP_ROUND_COORDS_DECIMALS` sets map center precision for local models (0 to 5 decimal places, default 2). Cloud prompts use the same setting up to a maximum of two decimal places. Review the [provider fields](../developer/natural-language-search.md) before sending queries off-host.

## Data-use policy

`DATA_USE_ALLOW_NON_COMMERCIAL` and `DATA_USE_ALLOW_GREY_AREA` default to `true`. Set one to `false` to leave out sources by their [terms](../administration/integrations-administration.md#data-use-policy). `DATA_USE_LOCAL_QUERIES_ONLY` blocks third-party providers through the host when set to `true`, whatever is switched on. Downloads and updates have separate controls.

`OPENMAPX_ONLINE_INTEGRATIONS` lists integrations that are on by default although they ask third parties, for example `weather-bright-sky,photos-wikimedia`. Use `<integration>.<option>` for an option, such as `photos.osmImages`. A switch saved in Admin and `INTEGRATION_<ID>_ENABLED` win over this list.

### Privacy and retention

Configure and inspect `/imprint`, `/terms` and `/privacy` before accepting users. Missing values can leave disclosures incomplete.

| Information           | Host settings                                                                                                                                                                                                                         |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Operator              | `LEGAL_CONTROLLER_NAME`, `LEGAL_CONTROLLER_STREET`, `LEGAL_CONTROLLER_POSTAL_CODE`, `LEGAL_CONTROLLER_CITY`, `LEGAL_CONTROLLER_COUNTRY`, `LEGAL_CONTROLLER_EMAIL`, `LEGAL_CONTROLLER_PHONE`                                           |
| Privacy requests      | `LEGAL_DATA_REQUEST_EMAIL` (defaults to the controller email), `LEGAL_DEPLOYMENT_JURISDICTION` (for example `DE-BE`), `LEGAL_PRIVACY_SOURCES` ([JSON declarations](../administration/data-subject-requests.md#operator-held-sources)) |
| Hosting               | `LEGAL_HOSTING_PROVIDER`, `LEGAL_HOSTING_LOCATIONS`                                                                                                                                                                                   |
| Supervisory authority | `LEGAL_SUPERVISORY_AUTHORITY_NAME`, `LEGAL_SUPERVISORY_AUTHORITY_URL`                                                                                                                                                                 |

The following public settings are supplied through the API environment. Set them in `infra/docker/.env` and apply the configuration to the API service. Keep secrets, private instructions and individual case details out of these fields.

- Set `LEGAL_DPO_CONTACT` to the public contact details of your data protection officer, if appointed.
- Use `LEGAL_PRIVACY_DETAILS_EN` and `LEGAL_PRIVACY_DETAILS_DE` for equivalent plain-text notices in English and German. Use line breaks to separate topics. For each separately configured engine shown on `/privacy`, identify who operates it and where requests go. Keep credentials and internal addresses out of the public text. Explain your additional recipients, infrastructure logs, retention and international transfers as described in [Privacy setup](../administration/data-subject-requests.md#initial-setup). If there are no transfers outside the EEA, state this only after checking all providers. Missing text is flagged in that language on `/privacy`.
- For SMTP delivery, identify your mail service using `LEGAL_EMAIL_PROVIDER_NAME`, `LEGAL_EMAIL_PROVIDER_COUNTRY` (two-letter country code), `LEGAL_EMAIL_PROVIDER_PRIVACY_URL` and `LEGAL_EMAIL_PROVIDER_TRANSFER` (`eea`, `adequacy`, `dpf`, `scc` or `none`). Verify the selected mechanism and describe any onward transfers in the notices above.

`RETENTION_SERVER_LOG_DAYS` defaults to 30 days for API warnings and errors. `RETENTION_PRIVACY_CASE_DAYS` defaults to 1,095 days after closing a case. `RETENTION_AUDIT_LOG_DAYS` defaults to 365 days and `RETENTION_ADMIN_JOB_DAYS` to 30 for finished jobs. [Container and external logs](../administration/monitoring.md#container-log-rotation) require their own retention policies.

### Backups and alerts

- Daily backups, the local backup count and weekly restore tests require a [host timer](../administration/backup-and-restore.md#set-up-the-host-timer). The host sets [daily backups, copy limits and weekly restore tests](../administration/backup-and-restore.md#scheduled-backups) in `infra/docker/.env` using `BACKUPS_SCHEDULE_ENABLED`, `BACKUPS_SCHEDULE_TIME`, `BACKUPS_KEEP_LOCAL`, `BACKUPS_KEEP_OFF_HOST` and `BACKUPS_VERIFY_WEEKLY`. Only the host can set the [maximum backup age](../administration/backup-and-restore.md#count-retention) with `RETENTION_BACKUP_DAYS`.
- [Backup encryption](../administration/backup-and-restore.md#encryption) requires `BACKUP_RECIPIENTS` in `infra/docker/.env` for downloads, exports and off-host copies. The next transfer reads the file without a restart. Shell overrides have no effect on recipient selection.
- [Notifications](../administration/monitoring.md#notifications) use `OPERATIONS_NOTIFY_SEVERITY`, `OPERATIONS_NOTIFY_EMAIL` and `OPERATIONS_NOTIFY_WEBHOOK_URL`. Only the host sets `OPERATIONS_WATCHDOG` for [automatic restarts](../administration/monitoring.md#watchdog), which require a [host timer](../administration/monitoring.md#set-up-the-watchdog-timer).
