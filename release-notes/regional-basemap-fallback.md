---
impacts: [migration, operator-action]
---

## What changes

The main map can use OpenFreeMap or MapTiler outside your managed tile extract. The option is off by default. Offline packages stay local.

## Who is affected

Operators serving a regional basemap and people using their maps. Hosted tile coordinates reveal the approximate area viewed. OpenFreeMap receives the browser’s IP address. MapTiler requests pass through the API and count toward the operator’s quota.

## Required action

Apply the normal database migration to allow the new setting key. Existing values stay unchanged. To opt in, check that the managed tiles match the current extract, review the provider’s terms and select **Use hosted tiles outside local coverage** under **Admin → Settings → Map**. Save and reload the map. Tiles crossing the boundary use the hosted provider at every zoom. For very small extracts, almost every tile may be hosted.
