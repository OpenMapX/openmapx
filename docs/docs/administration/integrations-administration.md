---
title: Choose and configure providers
description: Choose hosted or local providers, enter credentials, control external data use and check which provider answers.
---

# Choose and configure providers

An **integration** adds a feature to OpenMapX. A **provider** answers requests for that feature. For example, Geocoding can ask Photon to find an address. Photon can run as a **service** on your server or at an external address. Enabling the integration alone neither starts a service nor selects it for every search.

Use the [integration directory](../guides/integration-directory.mdx) to look up built-in providers. **Admin → Integrations** shows what your instance actually loaded, including integrations from [community extensions](./community-extensions.md). You need a full administrator account to make changes.

Select **Run health checks** to check integrations. Open **More integration actions** to configure several integrations or reload them all. These actions apply beyond the current filter. Check the reload job in **Activity** for the result.

## Choose where requests go

Integrations that only use this instance, or open a link, start switched on. An integration that asks somebody outside your instance starts switched off, unless you [chose it during setup](../install/configuration.md#initial-provider-choices). Switching it on is all the permission it needs.

Start with one feature and an area you know. For a hosted provider, check the account plan, allowed uses, attribution, request limits and data sent before enabling it. For local services, check [capacity](../install/requirements.md) and allow room for the current data and its replacement during refresh.

| Feature                                                | Hosted options                                                                  | Run locally                                                                   |
| ------------------------------------------------------ | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| [Base map](../guides/map-tiles.md)                     | OpenFreeMap                                                                     | TileServer GL for your region and offline packages                            |
| [Address search](../guides/geocoders.md)               | Configured hosted search account                                                | Photon and Tachyon use prebuilt indexes. Nominatim and Pelias need imports.   |
| [Directions](../guides/routing-engines.md)             | Your own engine on another machine or a paid account                            | Valhalla for multiple modes, OSRM for regional driving or BRouter for cycling |
| [Public transit](../guides/transit-engines.md)         | Transitous for eligible open-source, non-commercial use, or a regional provider | MOTIS for managed refresh or OpenTripPlanner for a regional graph             |
| [OpenStreetMap queries](../guides/osm-data-queries.md) | Your own endpoint on another machine                                            | regol-server for snapshots or Overpass for replication                        |
| [Location history](../guides/dawarich.md)              | Connect an existing Dawarich instance                                           | Add the managed Dawarich services                                             |

To reduce costs, start with the default [service selection](../install/managing-services.md). Add local engines one at a time and stagger imports. Choose the smallest region that covers actual journeys, including border crossings. Photon and BRouter have separate region settings. Transit feed selection is independent of the street map. Use [targeted data builds](../install/preparing-data.md) to avoid rebuilding unrelated engines.

## Set up a provider {/* #configuring-an-integration */}

1. In **Admin → Integrations**, open the provider. Under **Overview**, read **Who receives requests** to see who receives what, and check the dependencies. **Data Sources** lists terms, credits and privacy information.
2. If it needs a local service, follow the feature guide above to prepare and start it. When changing the selection from the CLI, apply it to the API with `openmapx services start api`. Allow for a brief interruption.
3. Enter any endpoint and options under **Configuration**. Put API keys under **Credentials**. To [use an engine on another machine](../install/configuration.md#backend-endpoint-overrides), set its URL and optional **Endpoint authorization**, then verify the source on **Health**. Where available, the setup guide beside a field links to the provider's registration page. Check current prices and set usage limits on the provider account.
4. Save the settings and enable the integration. If several providers can answer, check [provider order](#provider-order) on the feature's own integration.
5. Check **Health**, then try a real request and read the map's credits. For a geocoder, search for a known address in your region. A result from a fallback can hide a missing key or incomplete import.

Changes to credentials, provider order, configuration and the enabled switch take effect without restarting containers. OpenMapX checks the new settings before saving them. A disabled integration uses its saved settings the next time you enable it.

If a change fails, check [Activity](./monitoring.md) before trying again.

- If nothing was saved, correct the settings and save again.
- If the change was saved but the reload failed, the previous settings are still in use. Fix the problem and choose **Reload**. This job can affect other integrations.
- If the configuration changed while you were editing or retrying, refresh the page and check the current values before making another change.

### Provider order

Open **Geocoding → Configuration → Provider order**. Check the current list before adding a provider from **Available**. Move your preferred provider up. Each change saves immediately. A saved list overrides automatic selection even when you add or remove a local engine. Check [how reverse lookup and suggestions work](../guides/geocoders.md) before entering private queries.

For [directions](../guides/routing-engines.md) and [transit](../guides/transit-engines.md), a trip crossing the edge of a known region can reach another enabled provider even when the local engine is healthy. Even inside the street extract, an empty managed MOTIS plan can reach another provider. Check hosted fallback permissions before relying on a local engine for privacy.

For features that append newly installed providers, moving one to the bottom still allows requests to reach it. Disable providers you cannot use. A provider marked **Not loaded** keeps its position for the next successful load. A host override makes the order read-only.

### Choose a service for an integration {/* #capability-bindings */}

If **Overview** asks for a binding, select which enabled service should supply that capability to this integration. The host can pick a single match automatically. Multiple candidates need a choice. A named dependency needs that particular service. Optional dependencies can stay unresolved, and only some integrations implement a fallback. [OSM queries](../guides/osm-data-queries.md#engine-order-and-public-requests) use a shared order instead.

A binding takes effect without restarting containers. OpenMapX starts the integration with the chosen service before saving the binding. If it does not start, nothing is saved and the previous service stays in use. Check **Saved** against **Active**. If the binding was saved but the old service is still active, fix the reload problem and use **Apply saved binding**. **Refresh binding status** checks the result without repeating the change. Refresh the page after a conflict with another administrator. Disabled integrations wait for activation.

## Why a setting has no effect {/* #the-config-cascade */}

Check the effective source in **Configuration** or **Credentials**. The first available value wins in this order.

1. Nonempty environment variable in the API process.
2. The integration's `config.json`.
3. Secret managed by the installed extension.
4. Secret in the encrypted vault.
5. Nonsecret setting managed by the installed extension.
6. Setting saved in the database.
7. Default declared by the integration.

Use **Admin → Integrations → Bulk Configure → Environment Variables** to copy exact override names for this installation. The list omits secret values. The [deployment configuration](../install/configuration.md#per-integration-and-per-service-overrides) passes only known fields to the API. After adding or updating an integration, reapply the API environment to pick up new override names. For example, to select only the Photon Geocoding integration, put `INTEGRATION_GEOCODING_PROVIDER_ORDER=geocoding-photon` in `infra/docker/.env` and run `openmapx services start api`. To edit the order in the panel again, remove the line and reapply the API environment.

A selected local service usually takes precedence over an integration endpoint, then the platform URL and any public default. For Photon, [check which engine receives the request](../guides/geocoders.md#choosing-between-photon-and-tachyon) before replacing a URL.

To use an external replacement, verify it first, stop and deselect the local service, check `openmapx services selected` for remaining dependencies and apply the change to `api`. Keep the old data until you verify the switch.

### Secrets

`openmapx compose render` generates `infra/docker/secrets/secrets-key` for the API vault. Protect and [back up](./backup-and-restore.md) this key separately from the database. Without it, integrations declaring secrets can fail to load even when the value comes from the environment. Never replace a missing key with a fresh one to recover existing secrets.

A stored credential can be hidden by a host override. Check its effective source before rotating it. The summary can count a missing optional key even if a particular request works. Edit fields marked as managed by an extension in **Admin → Extensions → Installed → Settings**.

## Data-use policy

An enabled integration may ask the recipients listed under **Who receives requests** on its **Overview**. To stop it, switch it off. Some integrations ask one of their sources only after you turn on an option, such as **Read restaurant websites** in **Restaurants** or **Look up restaurants on Uber Eats** in **Food Delivery**, or enter a key. Until then the list marks that source as not asked yet.

Two switches under **Admin → Settings → Data use** leave out sources by their terms, whatever is switched on. Both are on by default.

- Turn off **Non-commercial sources** on a commercial installation unless you have an agreement with these sources.
- Turn off **Unclear or undocumented terms** to leave out sources without published or clear terms.

No setting grants rights to forward, cache or redistribute data. `DATA_USE_ALLOW_NON_COMMERCIAL`, `DATA_USE_ALLOW_GREY_AREA` and `DATA_USE_LOCAL_QUERIES_ONLY` override the stored settings. [Apply the host settings](../install/configuration.md#settings-and-their-variables) to the API.

### Keep queries local

**Local queries only** stops all requests to third parties through the host, whatever is switched on, and disables online maps. Search, routing and transit engines at an address you entered stay in use, even on another machine. An extension's server stays in use only if you entered it as `localhost` or a private IP address. Check imports, updates, external links and extensions separately. Browser code or an extension's own service can still contact other sites. For strict isolation enforce an outbound firewall.

### Check who receives data

Compare `/privacy` with browser traffic and requests leaving the server, including extension proxies. Browser tiles expose the visitor's IP address. Server requests can include searches, coordinates, times or route endpoints. Previously downloaded data and old offline clients cannot be recalled remotely.

The recipient groups on `/privacy` follow the enabled integrations and their configuration. They omit local credits, downloads independent of a user request and link-only destinations. Credits on `/terms` also include excluded sources. If policy settings cannot be read, third parties are not asked. Check `data-use-policy` warnings.

For [OpenConditions](../guides/openconditions.md#read-public-data-from-another-server) and other extensions that read a server whose address you entered, name the operator, processing location and data sent in the [public service details](./data-subject-requests.md#initial-setup).

<details>
<summary>Provider-specific limits for forecasts, photos, reviews and bookings</summary>

Weather asks the enabled providers in their order. The free Open-Meteo services are for non-commercial use only.

Photos and Reviews ask every enabled provider. The order decides who comes first. To stop asking one, switch its integration off. The server fetches photos for your visitors. Every result carries a short-lived reference, so visitors cannot use the server to fetch other addresses. Photos that OpenStreetMap links on Wikimedia Commons need **Photos linked in OpenStreetMap** in **Photos**.

Opening a booking link takes the visitor to the booking site. With **Look up booking links online** in **Hotels**, the server asks Wikidata for the hotel's entity ID to find an exact booking link. An empty result never sends the name to Trip.com.

Turn on **Read restaurant websites** in **Restaurants** and **Look up booking links online** in **Hotels** to show menu, ordering and booking links that a restaurant or hotel offers on its website. When someone opens such a place, the server reads one page of the website named in the map data, after checking the site's `robots.txt`. The website's operator sees your server's address and domain, and nothing about the visitor. The server reads public HTTPS sites only.

</details>

### AI-assisted search disclosure

Local language processing is enabled by default. A cloud model takes part once you add it with its key to `search-nlp` under **Integrations**, under the configured privacy mode. Check `/terms` for the search disclaimer and `/privacy` for active cloud processors. A custom cloud-compatible endpoint needs a processor name, country and privacy URL. If you set a separate private model URL, name the operator and location on `/privacy`. That server can receive the full search text and map coordinates with up to five decimal places, even with cloud search off. Local interpretation can still lead to an external search or routing request.

## Integration health

| Symptom                | Check                                                                                                                                                                     |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Failed to load**     | Open the detail page for the failed step. Correct the problem and choose **Reload** or disable the integration.                                                           |
| **Unconfigured**       | Check required settings, credentials and selected services.                                                                                                               |
| **No health check**    | OpenMapX probes only what runs in your deployment. For a hosted supplier, try a real request and check [provider health](./monitoring.md#transit-provider-health).        |
| **Down**               | Inspect the latest probe error, endpoint, DNS and timeouts. External probes to private addresses can be refused.                                                          |
| **Up**, but no results | Check provider order, policy, account quota, geographic coverage and data age. One working subcheck can be enough for a positive result when the others are unconfigured. |

### Stale data and skipped providers {/* #upstream-cache-and-provider-circuits */}

A cached response may be served during refresh or after an error. Read the observation time. For providers with shared quotas, a Valkey outage can leave only cached data available. Look for `store_unavailable` and [check Valkey](../guides/supporting-infrastructure.md#valkey--the-cache) before retrying.

Repeated connection, authentication or response failures can temporarily stop calls to a provider. Check the upstream error and fix any invalid credentials. Recovery probes use increasing delays from five minutes to an hour. Empty results, quota denials and policy exclusions have separate causes.

### Air-quality metrics

On the [network-restricted metrics endpoint](./monitoring.md#metrics), compare `air_quality_requests_total` with `air_quality_provider_calls_total`. A skipped provider due to health or policy did not receive a request. Check `quota_truncated` and stale responses before attributing an empty map to a provider outage. Use `air_quality_evidence_count` to check how many observations were returned and the `air_quality_request_duration_ms` and `air_quality_provider_call_duration_ms` series to separate total and upstream latency.

## Ride hailing

**Ride Apps** can open external booking apps without partner credentials. **GOFS On-Demand Rides** uses the MobilityData registry by default. Unreachable feeds are hidden. Adding credentials to **Ride Partners** alone does not activate a booking provider.

To add a General On-Demand Feed Specification (GOFS) feed, open **GOFS On-Demand Rides → Configuration → Additional GOFS feeds**. Enter a stable ID, display name and HTTPS discovery URL. Reusing an ID overrides that registry entry. For a keyed feed, select **API key slot** 1, 2 or 3 and enter the key under the matching **Credentials** field. Montréal has its own field. Prefer header authentication because query parameters can appear in logs.

Try a pickup and destination inside the service area. Quote requests can send both points and addresses to the feed. OpenMapX marks the response `no-store`, but upstream retention is separate. Enable **Allow side-by-side fare comparison** in **Ride Hailing** only if your agreements permit it. Providers that forbid comparison stay separate.

## Transfer configuration and credentials {/* #portable-configuration-and-protected-credentials */}

Use **Admin → System → Configuration transfer** to copy settings between instances. For disaster recovery use [Backup and restore](./backup-and-restore.md).

1. Export configuration and read the omissions. The JSON file covers application and integration settings, provider order, bindings and prerequisites. Configure [deployment settings](../install/configuration.md#deployment-settings) and [services](../install/managing-services.md) on the destination host. Keep host overrides, bootstrap keys and vault credentials separate.
2. On the destination, install missing extensions and resolve required credentials. Import the JSON file (up to 1 MiB), review the preview. It expires after ten minutes or when the underlying configuration changes.
3. Apply the reviewed changes. If **Activity** reports a partial result, check the saved values and reload the affected integrations. Imported authentication settings remain drafts until you apply the sign-in policy.

For integration credentials, select the effective vault entries to export, confirm a fresh administrator sign-in and use a passphrase between 12 and 1,024 UTF-8 bytes. Protect the encrypted `openmapx-vault-transfer.json.enc` file (up to 1 MiB). If the download fails, authorize another export. Transfer the passphrase separately.

Sign in again on import, decrypt and review the selected fields before applying. Only selected credentials are overwritten. Changing choices requires another confirmation. The encrypted preview expires after ten minutes. Move [service credentials](../install/managing-services.md) and [transit feed keys](../install/preparing-data.md#transit-schedule-sources) separately on the host.
