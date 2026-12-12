---
impacts: [security, operator-action]
---

## What changes

Extension admission rejects incompatible web protocols and unavailable Zod imports earlier. The backend SDK's safe fetch helpers reject custom transports so connections use the addresses checked by the host. The JSON helper always parses the complete response.

## Who is affected

Operators testing extensions built against the unpublished SDK and authors preparing their first release.

## Required action

Before installing or updating a candidate, run `openmapx-ext check-install` with the CLI matching the intended host. Ask the author to correct incompatible bundles, remove custom transports and use `safeFetchTextResponse` for raw text. Existing installations need no data migration.
