---
impacts: [breaking, operator-action]
---

## What changes

The optional geors service shares regional OpenStreetMap data with regol-server. Selecting geors directs place details, country and shared mobility city lookups and the Nominatim geocoder to the local service. General search keeps its configured provider order.

## Who is affected

Operators enabling geors and extension authors using the newly reserved ID `geors`. Nominatim lookups pause if the API cannot verify which services are enabled.

## Required action

Rename conflicting extension IDs and references. To opt in, prepare the regol extract, allow the initial Rust build and verify both indexes before applying the selection to the API. Review any hosted fallback providers. Disabling geors can restore public Nominatim access.
