---
impacts: [breaking, operator-action]
---

## What changes

The API verifies installed integrations against local installation records on startup and reload. An unreachable operations agent no longer prevents that verification. Missing or unreadable records keep the affected integration out of the API.

## Who is affected

Operators running installed extensions and developers loading integrations directly from a checkout.

## Required action

Render the instance with the matching CLI and service definitions so the API has the read-only installation records mount. Restore records and installed files together. For a trusted local development checkout only, set `OPENMAPX_TRUST_CHECKOUT_INTEGRATIONS=1` when loading unrecorded integrations. Production ignores this option.
