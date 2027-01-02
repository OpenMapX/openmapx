---
"@openmapx/extension-contracts": minor
"@openmapx/extension-cli": minor
---

Add two optional fields to a manifest's `dataSources[]` entries. `requests` says what the requests to a provider carry: `query` (the default) for what a visitor asks for, `fixed` for requests that are the same for everyone, `none` for a supplier that is only credited. `requiredConfigKeys` names the `configSchema` properties without which the source is not asked. Validation refuses a name that is not a property. Administrators see the resulting recipients before they switch an integration on.

An extension needs no change or approval in OpenMapX to contact a provider. The address an administrator enters in a URL setting may be private.
