---
impacts: [operator-action]
---

## What changes

Reverse lookups skip managed Nominatim and Pelias outside the current OSM extract when its boundary is known. Inside, an empty result ends the lookup. A failure still lets the next listed provider try. Text search and autocomplete keep their existing fallback order.

## Who is affected

Operators running managed Nominatim or Pelias with a regional extract. Repeated reverse lookups can use more hosted quota because lookups involving a known extract bypass the shared cache.

## Required action

Keep the imported database or index aligned with the current extract. Check **Geocoding → Configuration → Provider order** and remove providers that must never receive coordinates. Test points inside and outside the extract after switching regions.
