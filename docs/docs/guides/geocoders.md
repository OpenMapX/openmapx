---
title: Configure address search
description: Choose a geocoder, configure search order, prepare local Photon, Nominatim or Pelias and test a known address.
---

# Configure address search

A geocoder turns names and addresses into coordinates and can look up an address for a point. OpenMapX asks **only the geocoders in the provider order**. The initial list contains MapTiler alone. A key saved under **Settings → Map** alone does not configure search. MapTiler geocoding uses its own credential or the shared `MAPTILER_API_KEY` environment variable.

| Choose                  | When you need                                       | Setup                                          |
| ----------------------- | --------------------------------------------------- | ---------------------------------------------- |
| MapTiler                | Hosted address search                               | Obtain a key with geocoding access             |
| [Photon](#photon)       | Local search as you type                            | Download a prebuilt index                      |
| [Nominatim](#nominatim) | Local OpenStreetMap lookup and reverse geocoding    | Import an extract into a dedicated database    |
| [Pelias](#pelias)       | Addresses and places with Who's On First boundaries | Build an index and run four services           |
| [Entur](#entur)         | Norwegian place and transit-stop search             | Identify your application and choose a country |

The search box also asks [suggestion providers](./integration-directory.mdx#search-suggestions) independently. Even when Photon is your only geocoder, transit suggestions can send text to Transitous, Entur or a configured DB RIS service. In the directory, select **Search suggestions** under **Function** to identify providers. Disable unwanted integrations before entering private queries.

Hosted lookups can send search text, coordinates, language and map location to the provider through the API. Review [data use](../administration/integrations-administration.md#data-use-policy) and retain the supplier and OpenStreetMap credits.

## Select the provider {/* #pointing-the-app-at-your-geocoder */}

1. For a local service, complete one of the setup sections below and check its response. For MapTiler, open **Admin → Integrations**, find `geocoding-maptiler` and enter your [API key](https://cloud.maptiler.com/account/keys/) under **Credentials**. Check your plan's permitted uses, geocoding quota and key restrictions.
2. Enable the provider integration. For a managed local service, leave its endpoint empty and run `openmapx services start api` from the instance directory after changing the service selection. For a separate instance, check [endpoint precedence](../administration/integrations-administration.md#the-config-cascade).
3. Open **Geocoding → Configuration → Provider order**. Add the provider from **Available** and move it up. Remove providers that should never receive fallback queries. For host-managed configuration, set `INTEGRATION_GEOCODING_PROVIDER_ORDER` to a comma-separated list such as `geocoding-photon,geocoding-maptiler` and apply the API environment.
4. Type a known street name inside your coverage and check the credits under the suggestions. Select a result and check its position. Test a point on the map for reverse lookup.

If the results come from another provider, check the selected order, the provider's **Health** tab and the local query examples below. During a switch, keep the previous index until you have verified the replacement.

The order governs general geocoding. Separate lookups for OpenStreetMap references, place details and specialist codes can still use other sources. Check Geocoding's `nominatimUrl` and [OSM query settings](./osm-data-queries.md) for those requests. The optional `geocoding-motis` can send lookups to [Transitous](./transit-engines.md) when local MOTIS is unavailable or returns no match.

:::caution[Public geocoders have usage restrictions]

Without a local or configured endpoint, Photon and Nominatim can use public servers. [Komoot's Photon demo](https://github.com/komoot/photon#demo-server) permits only very occasional searches. The [public Nominatim policy](https://operations.osmfoundation.org/policies/nominatim/) prohibits autocomplete, requires application identification and attribution, and caps the entire application at one request per second. Do not select public Nominatim for search as you type.

:::

## Photon

Set the region in `infra/docker/.env` **before the first start**. Photon defaults to `planet` independently of `OPENMAPX_REGION`. Choose a [region with a prebuilt index](https://github.com/rtuszik/photon-docker#available-regions).

```dotenv
PHOTON_REGION=germany
```

Run these commands from the instance directory on the Docker host. Watch the download and extraction, then leave the log view with Ctrl+C.

```bash
openmapx services enable photon
openmapx services start photon
openmapx services logs photon --follow
```

```bash
curl -fsS 'http://127.0.0.1:2322/api?q=Berlin'
```

Look for Berlin in `features` and [select](#pointing-the-app-at-your-geocoder) `geocoding-photon`. The default 720-hour refresh interval and parallel update strategy require space for both old and new indexes. Check disk space and the index region if startup stalls. The 8 GiB container limit does not establish how much capacity worldwide search needs.

## Nominatim

Generate a separate password with `openssl rand -hex 32`. Set `NOMINATIM_DB_PASSWORD` in `infra/docker/.env` before enabling Nominatim. It must differ from `POSTGRES_PASSWORD`. The image applies the password at initial import. Editing it later does not rotate an existing database's password.

By default `NOMINATIM_UPDATE_MODE=none` keeps the imported snapshot. For continuous updates, set a replication feed matching the extract **before** switching modes. The default feed is worldwide and can introduce changes from outside the region. For Germany, use these settings.

```dotenv
NOMINATIM_REPLICATION_URL=https://download.geofabrik.de/europe/germany-updates/
NOMINATIM_UPDATE_MODE=continuous
```

With [data-manager running](../install/preparing-data.md), download the extract and let the first startup import it. Allow disk space for the database, flat nodes and temporary files. The 64 GiB container limit is a ceiling. Adjust `NOMINATIM_THREADS` for your host.

```bash
openmapx data download osm europe/germany
openmapx services enable nominatim
openmapx services start nominatim
openmapx services logs nominatim --follow
```

The import can outlast the initial health-check grace period. Check for an answer before selecting `geocoding-nominatim`.

```bash
curl -fsS http://127.0.0.1:8088/status
curl -fsS 'http://127.0.0.1:8088/search?q=Berlin&format=jsonv2'
```

Check the displayed address and test reverse lookup. If only reverse lookup works, inspect the service's `REVERSE_ONLY` and `IMPORT_STYLE` settings. Apply replication changes with `openmapx services start nominatim` and check the data timestamp.

## Pelias

Pelias needs Elasticsearch, Placeholder and Point-in-Polygon alongside its API. Check the Docker host's `vm.max_map_count` with `sysctl vm.max_map_count`. Elasticsearch needs at least `262144`. If lower, increase it on the host and persist that setting across reboots.

For a **rebuild**, first stop all four consumers with `openmapx services stop --preset pelias`. The build uses temporary Elasticsearch storage and keeps the previous index on failure. Allow space for both. Restart the services after a failed rebuild to serve the previous index.

```bash
openmapx data download osm europe/germany
openmapx services enable pelias
openmapx services build pelias --region europe/germany
openmapx services start --preset pelias
curl -fsS http://127.0.0.1:9200/_cluster/health
curl -fsS 'http://127.0.0.1:4300/v1/search?text=Berlin&size=1'
```

Check for a green or yellow cluster and a feature with the expected label. If the cluster is red, check disk space, kernel settings and logs. Select `geocoding-pelias`. For an external installation, supply a reachable endpoint. Pelias has no public fallback.

## Entur

In `geocoding-entur`, set `clientName` to your application identity for the `ET-Client-Name` header. The default `boundaryCountry` is `no` for Norway. Use one lowercase two-letter country code or an empty string to remove the country filter. `multiModal` accepts `parent` (default), `child` or `all` for grouped stops.

Keep the endpoint unversioned, for example `https://api.entur.io/geocoder`. Select the integration, search for Oslo Central Station and verify the suggestion and source. If transit stop search differs, check `transit-entur` separately. It has its own `geocoderEndpoint` and filters.
