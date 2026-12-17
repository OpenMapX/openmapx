---
impacts: [migration]
---

## What changes

Without a saved provider order, address search now uses Photon Geocoding alone when local Tachyon or Photon is selected. With both engines, Tachyon runs first and Photon handles misses and errors. With neither, the default remains MapTiler alone.

## Who is affected

Operators running a local geocoder or maintaining prebuilt Tachyon indexes. Explicit orders and engine preferences still apply.

## Required action

To keep using MapTiler first, save that order before upgrading. To keep Photon first with both local engines, set **Preferred local geocoder** to Photon. Check any configured Photon endpoint before enabling Tachyon alone, since it can receive fallback queries.

For optional automatic index updates, run `openmapx data tachyon download` once for the prebuilt countries you want to manage and schedule `openmapx data tachyon refresh` daily on the host. Set `TACHYON_AUTO_REFRESH=false` in `infra/docker/.env` to pause it.
