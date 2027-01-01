---
title: Map layers and controls
description: Change the base map, read traffic and hazard layers, rotate the map and estimate travel time.
---

# Map layers and controls

Open **Layers** in the lower-left map controls. Choose one base map and add the information you need. Check the legend for filters, coverage and loading errors. If a layer is empty, zoom in or try a different area. A blank layer cannot tell you that roads are clear or a hazard has passed.

## Base map styles

Start with **Default** for streets. **Satellite** needs imagery from the operator or an approved MapTiler account. Hosted terrain, contours and cycling raster tiles are unavailable. If a style shows a blank map, return to **Default** and ask the operator to [check tile sources](../guides/map-tiles.md).

Choose **Globe view** to see Earth in 3D. **Day and night** follows the Sun. To explore another date or time, turn on **Daylight & time zones**. This pauses the globe's lighting. The Milky Way (ESO/S. Brunier, CC BY 4.0) and city lights (NASA Black Marble, 2016 composite) are bundled images.

## Places while browsing

Zoom in to see more businesses and destinations. Labels compete for space. [Search nearby](./search.md) to find places that have no visible label. An operator can add [regional place data](./overture-places.md) independently of the base map.

## Transportation

**Traffic** uses TomTom. **Traffic flow** and **Road conditions** need a provider such as [OpenConditions](../guides/openconditions.md) and are listed only while the instance has one. **Traffic** and **Traffic flow** switch each other off. Open **About traffic** in the legend for the source and limits. Opacity distinguishes measured, estimated and typical speeds. An uncolored road may lack data. A stationary queue and a closed road require different information. Check **Road conditions** for closures and [the route card](./directions.md#reading-traffic-information) for delays included in travel time.

Filter **Road conditions** by incident type and severity. Select a marker or line to read the affected direction, restrictions, schedule and source update time. A condition leaves the map when its source stops vouching for it, even if the map can't refresh. Choose **Show on map** to add available [message signs, road weather, maintenance vehicles and border crossings](./mobility-data.md). The browser remembers these choices.

**Transit lines** shows mapped routes. The [schematic transit map](./public-transit.md#schematic-transit-map) replaces them with a rail diagram. **Live transit** shows available vehicle positions. **Airports** adds locations and airport details.

Driving and motorcycle trips can switch on road conditions and traffic flow automatically. Transit journeys can turn on lines and live positions. Layers added for the trip switch off afterward unless you changed them yourself.

## Weather and hazards

Use **Weather** for radar and available weather maps. Choosing [Air quality](./air-quality.md) switches that layer off and shows monitoring stations. **Environment** shows readings from community sensors.

**Weather alerts**, **Earthquakes**, **Wildfires** and **Natural events** appear only when the instance has a provider for them. Inspect the source, issue time and affected area. The map clears weather warnings four minutes after the last successful refresh. Check the issuing agency directly if updates fail.

Zoom to level 7 to see individual fire detections. At wider scales the layer shows density. Select the sensor in the legend. Low-confidence detections are hidden unless you turn them on. A detected hotspot alone gives no fire perimeter.

## Outdoor and 3D views

Use **Cycling**, **Hiking**, **Winter sports** or **Nautical** for specialist map details. **Satellite imagery** adds NASA imagery over the base map. For ground-level photos, use [Street-level imagery](./street-level-imagery.md).

<span id="forests-street-objects-and-street-paint" />Turn on **3D view** and zoom in to see buildings and available landmarks. Select a landmark for details. Street furniture and road markings require [street detail tiles](../guides/map-tiles.md). Offline maps and the car display omit landmark models, forests and street details.

In a tilted view, tall buildings with known heights can appear before the rest of the street. Distant place names become less prominent while you browse. On **Terrain**, the horizon and shading adapt to the elevation range in view. If rendering slows down, the map can temporarily reduce forest density and defer extra detail.

The map credits visible models. Barrelman models are CC0. Open Landmarks models use CC BY 4.0 or their individual licenses. Placements use ODbL data from OpenStreetMap contributors. Operators can exclude individual entries under **3D landmarks → Hidden models** using one `provider-id:asset-id` per line.

## Map tools

Choose **Measure** to draw a path and read its distance or area. **Travel time** estimates the area you can reach within a time limit. Road modes need a compatible routing provider such as Valhalla. Public transit needs MOTIS. Check a specific journey in **Directions** before relying on the estimate.

## Your own files

Open the main menu and choose **Import file (GPX, GeoJSON, KML)**. The map shows named points, areas and tracks. Select the filename at the bottom to reopen the panel or **×** to remove the file. To keep the points, [import them as saved places](./saved-places.md).

Each track shows its length and direction. If the file includes heights, you also see climbs and an elevation profile. Use the two arrows beside the length to reverse the track without changing the file. Choose **Directions to the start** to plan how to reach it.

Choose **Follow** to walk or cycle along the track. Even offline, you can see your position, remaining distance and estimated time, including climbs when available. If you stray, the map shows how far you are from the track. It cannot give turn instructions or reroute you.

The map joins gaps in a recording with straight lines. Check that you can cross them. **Follow** is unavailable for tracks shorter than 50 m or with a gap over 500 m.

The file stays on this device, also while you follow it.

A file can have up to 50 MB and 100,000 points, enough for a day recorded every second.

## Align to streets

Zoom to level 13 or closer and choose the grid button to rotate the map to nearby streets. Try another location if the streets have no clear common direction. Alignment uses loaded roads and is unavailable during navigation. Use the compass to return to north.

## Reopening the map

Turn on **Settings → Map → Remember map view** to save the last position and zoom in this browser. This is off by default. Turning it off, signing out or changing accounts deletes the saved view. A shared link or reload still uses the view in its address. Earlier links can remain in browser history.

On OpenMapX vector maps, labels can include the local script below a translated name. Turn off **Show local place scripts** in **Settings** to show one language. The car display always uses one language.
