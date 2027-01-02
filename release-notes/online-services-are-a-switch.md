---
impacts: [breaking, migration, operator-action]
---

## What changes

Switching an integration on is now all the permission it needs to contact its provider. The list of permitted providers in the API, **Approved source IDs**, review codes, **Remote extension operations** and **Proxy token** are gone. An installed extension can use any public service, including ones OpenMapX has never heard of, without a change to OpenMapX.

Integrations that ask somebody outside the instance start switched off. Each one lists under **Who receives requests** who gets what, and whether the license or the terms limit its use. Setup offers a recommended set of services that need no account, and `OPENMAPX_ONLINE_INTEGRATIONS` or `openmapx init --online recommended` switch them on.

An address that an administrator enters for an integration may be private, also for an installed extension. The host adds **Endpoint authorization** to an installed integration with exactly one address setting.

Photos, street-level images and tides of installed extensions are treated like those of built-in integrations. Photos and Reviews also ask providers that are missing from the saved order.

**Non-commercial sources** and **Unclear or undocumented terms** are on by default. **Local queries only** still stops all requests to third parties.

MET Norway, the free Open-Meteo services, menu links from restaurant websites and other lookups that were unavailable can be switched on again.

## Who is affected

All operators, and developers of extensions.

## Required action

Install with an empty database and new storage, because the unreleased database baseline has changed. Restart every API process with the same version.

After the installation, open **Admin → Integrations** and switch on the online services you want. On a commercial installation, turn off **Non-commercial sources** under **Admin → Settings → Data use**. Remove these settings from `infra/docker/.env`, they have no effect any more: `DATA_USE_APPROVED_SOURCES`, `BASEMAP_ONLINE_APPROVED`, `MAPTILER_SATELLITE_PROXY_APPROVED` and `OVERPASS_CONTROLLED_ENDPOINT`. For an extension that reads a server with a token, enter the full header value, for example `Bearer YOUR_TOKEN`, under **Credentials → Endpoint authorization**.

Extension developers can drop the declaration of remote operations. Set `requests: "none"` on a data source that is only credited, `requests: "fixed"` on one whose requests are the same for everyone, and list a key or an option it depends on in `requiredConfigKeys`. See [Say who receives what](https://docs.openmapx.org/developer/building-an-external-extension/#approve-a-static-source).
