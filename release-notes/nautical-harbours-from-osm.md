---
impacts: [breaking, operator-action]
---

## What changes

The harbours of the **Nautical** layer now come from OpenStreetMap instead of the OpenSeaMap harbour list, whose public address no longer exists. OpenMapX asks only a local OSM query engine for them. They appear from zoom level 9 on, and only where the local OSM data covers the area.

The setting `harbourApiUrl` of **Nautical** and its health check are gone.

For API clients of `/api/integrations/overlay-nautical`:

- `GET /harbor/:id` is gone. `GET /harbor-facilities?lat=…&lng=…` returns `facilities` and `contributors`. It no longer names the nearest tide station.
- `GET /harbors` identifies a harbour by its OpenStreetMap object, such as `way/123`, instead of the number from OpenSeaMap. It leaves out `name` where there is none and no longer sends `lat`, `lng`, `category` and `wikiUrl`. `type` is `marina`, `fishing`, `anchorage` or `harbour`. `partial: true` says that the local data ends within the area.

## Who is affected

Installations that set `harbourApiUrl` to their own harbour list, installations without a local OSM query engine, and custom clients of these two routes. Harbours that people saved from the old list and shared links to them still open.

## Required action

To show harbours, [run a local OSM query engine](../docs/docs/guides/osm-data-queries.md) with data for the coasts you need. Without one, the legend says "Not available right now". A configured `harbourApiUrl` has no effect and can be removed. Custom clients must use the new route and identifiers.
