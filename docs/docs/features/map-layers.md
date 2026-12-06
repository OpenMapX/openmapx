---
title: Map layers & overlays
description: Choose a base map and add traffic, weather, transit, hazards, and other map information.
sidebar_position: 5
---

# Map layers & overlays

Open **Layers** in the lower-left map controls to choose a base map or add
information such as traffic, weather, or transit. On smaller screens, open the
layer panel for the full selection. The available entries depend on enabled
integrations.

Choose one base style at a time. Several overlays can be active together, except
where their displays conflict. Use a layer's legend to read its scale, filters,
and loading or unavailable status.

## Base map styles

A base style is the foundation, and exactly one is active at a time. OpenMapX
ships four:

| Style         | What it shows                                                                                         |
| ------------- | ----------------------------------------------------------------------------------------------------- |
| **Default**   | Roads, labels, land use, water, and soft mountain shading.                                            |
| **Satellite** | True-color aerial and satellite imagery, with street and place labels drawn on top.                   |
| **Terrain**   | The street map with shaded relief, elevation tinting, contour lines, and 3D terrain when you tilt it. |
| **Cycling**   | A bike-oriented base that foregrounds cycle routes and infrastructure.                                |

Where the data comes from depends on how your instance is configured. The street
map is served by your tile stack (a self-hosted tile server, OpenFreeMap, or MapTiler Cloud).
Default and Terrain add elevation data on top of it: Mapterhorn when you host
your own tiles or OpenFreeMap, MapTiler Terrain with a MapTiler basemap, or a DEM of your own
(see [Map tiles](../guides/map-tiles.md)). Default only shades mountains softly
between zoom 6 and 14; Terrain shows the full relief at every zoom. Satellite imagery comes from MapTiler and
needs `MAPTILER_API_KEY`; the cycling base uses Thunderforest when a key is set and
CyclOSM otherwise. The picker always lists all four bases, so a base whose
source isn't configured on your deployment shows no imagery. While an offline
package is active, Default and Terrain show the flat street map. The picker also has a
**Globe view** toggle that switches the map from a flat projection to a 3D globe.

Zoomed out, the globe sits in dark space with stars and the Milky Way, and a
blue atmosphere glows around it. **Day and night**, on by default and shown next
to the globe toggle while the globe or the 3D view is on, lights the globe from the Sun's real position
(and the 3D view, see [Lighting in the 3D view](#lighting-in-the-3d-view)):
the night side darkens, a warm band marks the twilight, and the Sun appears in the
sky. With satellite imagery the night side also shows city lights. The
**Daylight & time zones** layer draws its own day and night for a time you can
choose, so the two never show together: opening it pauses the globe's lighting
until you close it, and choosing **Day and night** closes it. Labels, routes
and overlays are never darkened. The lighting fades out between zoom 5 and 7, and
the space background gives way to the usual sky by zoom 8. The
Milky Way (ESO/S. Brunier, CC BY 4.0) and city lights (NASA Black Marble 2016, a
yearly composite rather than a live view) are bundled with the app, so they make
no request to another service; they are not available offline.

## Places while browsing

The owned street map introduces a small selection of named restaurants, cafés,
bars, bakeries and shops at neighborhood zooms 14 to 15. These labels yield space
to existing destinations, transit and road names; they do not show every business.
The ordinary close-up POI layers take over from zoom 16. Parking and small
street fixtures keep their later introduction.

Visibility depends on the local rank and coverage of the active OpenMapTiles
dataset, followed by label collisions. Rank is not a rating or popularity score.
Tap a visible business symbol to open its place sheet; category search can find
additional destinations that are not labeled on the map. See the
[comparison baseline](../developer/map-comparison-baseline.md) for fixed German
examples and how to assess cartography changes.

When an operator publishes a regional place snapshot, the map automatically adds
ranked named OSM and Overture destinations during ordinary browsing, without a
category search or a switch in Layers. Essential destinations start at zoom 13; everyday businesses
appear later, and indoor/non-ground tenants wait until zoom 18. Label collisions
still limit what is visible. These ranks express usefulness and source importance,
not ratings, popularity, or a promise that a business is currently open.

These places are ordinary map content, not an overlay you turn on: there is no
Layers entry, legend or loading message, and links that still carry the old
`ov=ambient-places` token keep working but no longer write it. The map avoids
repeating a confidently matched owned-basemap label or an already
selected/category-result marker. Tapping a matched label opens the same
canonical place identity as search, and the credits strip names the sources of
the labels actually drawn. Outside the published region, before publication, or
when the operator disables the snapshot or it is older than 90 days, normal map
browsing continues with the basemap alone. An operator can still turn the
integration off in administration. See [Overture Places](./overture-places.md)
for source policies and operator setup.

## How overlays work

Overlay integrations contribute entries to the layer picker. Enabling a layer
adds its map content and applicable source credits; disabling it removes them.
Some pairs exclude each other: weather and air quality, schematic and ordinary
transit lines, or the two traffic-flow displays.

An enabled entry does not prove its data source is configured or responding.
Some unavailable layers remain listed and explain the problem in their legend.
Others require a closer zoom before loading. Operators can check integration
enablement, credentials, source policy, and backend services under
[Admin → Integrations](../administration/integrations-administration.md).

## The overlay catalog

The built-in overlays group into a few themes.

### Transportation

| Overlay                   | Shows                                                                                                | Data                                                                                                                                   |
| ------------------------- | ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| **Traffic**               | Live traffic-flow coloring on roads                                                                  | TomTom Traffic (needs an API key)                                                                                                      |
| **Traffic flow**          | Congestion coloring from your own road-conditions feeds                                              | Installed flow provider (for example the [OpenConditions extension](../administration/community-extensions.md#example-openconditions)) |
| **Transit lines**         | Public-transport routes and lines                                                                    | OpenStreetMap                                                                                                                          |
| **Schematic transit map** | Metro-map style network plans with layout and network-group choice (mutually excludes Transit lines) | [LOOM](./schematic-transit-map.md) (University of Freiburg), OpenStreetMap-derived                                                     |
| **Live transit**          | Real-time bus, tram, and train positions                                                             | Live-vehicle feeds (e.g. DB RIS, Entur)                                                                                                |
| **Airports**              | Airport locations and metadata                                                                       | OurAirports                                                                                                                            |
| **Road conditions**       | Incidents, roadworks, and closures                                                                   | Installed provider (for example the [OpenConditions extension](../administration/community-extensions.md#example-openconditions))      |

The traffic overlay needs a TomTom API key (set in the admin panel or via
`.env`), and only renders above a minimum zoom. The **Traffic flow** overlay is
the self-hosted alternative: it colors roads by congestion using a green-to-dark-red
gradient (free-flow, light, moderate, heavy, severe) computed from the ratio of
current to free-flow speed when the
[OpenConditions extension](../administration/community-extensions.md#example-openconditions)
(or another compatible flow provider) is installed,
with line opacity marking whether each reading is measured, estimated, or typical.
Only roads with a speed reading or a declared traffic level are colored; a road
without traffic data keeps its normal map appearance rather than reading as
free-flowing. It needs no API key, and because it and the TomTom **Traffic** overlay both color
flow, turning one on turns the other off. Its tiles come from the installed flow
provider through the Martin tile server; without one, or while its tiles fail to
load, **Traffic flow** stays in the layer list and its legend says the data is
unavailable. The live-transit overlay picks
one vehicle-position provider per visible region. The **Road conditions** overlay
plots traffic incidents, roadworks, hazards, and closures. It features an
interactive, filterable legend allowing users to filter by incident
type (roadworks, closures, lane closures, accidents, congestion, detours, hazards,
obstructions) and minimum severity (low, medium, high, critical). Clicking an
incident displays a localized card: what it is and the road and direction it
affects, how much it affects traffic, until when it holds (or when it starts,
including recurring schedule windows in the source's local timezone), what it
does to traffic (closed roads and lanes, vehicle limits, delays, detours), the
source's own description (a long one shows its first lines and opens in place with
"Show more"), and one credit line per source with when it was last
updated. Overlapping markers are automatically grouped into a single scrollable
popup (ordered most-severe first) so all incidents at the same spot stay reachable, and
linear events (such as segment closures) render as line segments directly on the map.
Where a feed provides measured speed, an incident popup also estimates the delay
in minutes; otherwise it preserves the source's declared level of service rather
than inventing a speed.
The legend's **Show on map** list switches the overlay's layers: the incidents
(on by default) and, where the server has a source for them, **Message signs**,
**Road weather**, **Road maintenance** vehicles and **Border crossings**, which
start off. A switched-on layer shows its color key, or says when nothing is in
the area; its markers carry the layer's own glyph and open in the place panel.
The incident filters show only while the incidents are on. These layers are the
same [mobility data sources](./mobility-data.md) the search finds, drawn for the
area in view and refreshed as the map moves. The browser remembers which layers
are on and how incidents are filtered, so they come back on the next visit.
While you navigate a car, bike or walking route, the incidents shown are those
along the route and up to about 1 km beside it, so the map stays readable; the
phone and Android Auto show the same. Outside navigation the overlay shows
everything in view.
Without an installed road-conditions provider (such as the
[OpenConditions extension](../administration/community-extensions.md#example-openconditions)),
**Road conditions** stays in the layer list and its legend
says traffic incidents are unavailable instead of showing a clear road.
Navigation then reports live incidents as not current.
These overlays complement the dedicated [public transit](./public-transit.md) and
[directions](./directions.md) features rather than replacing them.

The **Traffic flow** legend uses a compact **Fast/Slow** color scale. Open
**About traffic** with the info button in either traffic legend for its source
and limitations. The owned legend also explains measured, estimated and typical
readings there, using the same opacity as the renderer. A hidden layer stays
explicitly labelled hidden.

The tile formats expose no usable upstream/publication time or completeness
metadata, so the details say the update time is unknown and some roads may be
missing. Downloading a tile does not establish fresh measurements. Road colors
do not establish whether traffic delays are included in a route's travel time.

**Map colors do not verify traffic influence on a route.** The routing engine can
differ from the displayed overlay: hosted TomTom traffic over a self-hosted
Valhalla route is still a map visualization. Directions cards show estimated
traffic delays when comparison data is available and explain road-update
verification separately; see
[Reading traffic information](./directions.md#reading-traffic-information).

### Context-aware layers

Useful layers follow the task without becoming permanent preferences. Opening a
driving or motorcycle route enables **Road conditions** and **Traffic flow**;
planning or navigating a transit trip enables **Transit lines** and **Live
transit**. Only layers available on the deployment are touched. A layer that was
already on stays on afterward, a manual toggle made during the trip is respected,
and layers enabled only by the context switch back off when it ends.

### Environment & weather

| Overlay            | Shows                                                                                   | Data                                                                                      |
| ------------------ | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| **Weather**        | Precipitation radar animation, plus temperature/precipitation/cloud/wind/pressure tiles | RainViewer, OpenWeather                                                                   |
| **Weather alerts** | Active severe-weather warnings                                                          | NWS, Environment Canada, DWD, MeteoAlarm (when the OpenConditions extension is installed) |
| **Air quality**    | Raw pollutant concentrations from monitoring stations                                   | Canonical provider orchestration (including OpenAQ when configured)                       |
| **Environment**    | Readings from community environmental sensors                                           | openSenseMap, Sensor.Community                                                            |

The weather overlay's radar loop uses RainViewer without a key (returning
HTTP 451 if RainViewer is excluded by policy); its temperature, precipitation, cloud,
wind, and pressure tiles require an OpenWeather API key (`INTEGRATION_OVERLAY_WEATHER_OWM_API_KEY`).
If an OpenWeather sublayer is selected while unconfigured or unavailable, the UI
automatically falls back to the RainViewer radar loop. The weather overlay here is
the map-wide layer. The per-place forecast lives in the [weather](./weather.md)
feature.

The air-quality overlay uses a continuous numeric concentration scale rather
than AQI health categories. See the [air-quality monitor map](./air-quality-map.md)
for its pollutant, provenance, and degraded-data semantics.

### Daylight & time zones

| Overlay                   | Shows                                                                                                                                | Data                                                                                   |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| **Daylight & time zones** | Day/night terminator with civil, nautical, and astronomical twilight shading, plus time zone boundaries and their current UTC offset | Terminator computed locally; boundaries from timezone-boundary-builder (OpenStreetMap) |

The terminator is computed locally from the sun's position for the selected
date and time; it credits no external source. Time zone boundaries are a
separate sub-toggle: polygons derived from OpenStreetMap under the ODbL,
tinted and labeled with their current UTC offset, rendered up to zoom 8 (past
that, city scale, the boundaries get noisy and the fill loses its point).

Boundary data is bundled with the integration rather than fetched for each view.
It describes mapped time zones; use the displayed date and offset when comparing
places.

### Hazards & natural events

| Overlay            | Shows                                                                   | Data                                        |
| ------------------ | ----------------------------------------------------------------------- | ------------------------------------------- |
| **Earthquakes**    | Recent earthquakes, sized by magnitude                                  | USGS                                        |
| **Wildfires**      | Fire hotspots, active fire perimeters, burnt areas and smoke            | NASA FIRMS, EUMETSAT, NIFC, EFFIS, NOAA HMS |
| **Natural events** | Tropical cyclones, volcanoes, floods, droughts and other ongoing events | NASA EONET, GDACS                           |

The earthquake, wildfire, natural-event, and weather-alert layers are populated
when the [OpenConditions extension](../administration/community-extensions.md#example-openconditions)
(or another hazards provider) is installed from the extension store. Without an
installed provider the overlays stay in the layer list and their
legends say the data is unavailable. The weather alert layer, which loads the
whole world at once, credits every feed it loaded; the other layers credit the
feeds of what they drew. Weather alerts are cleared from the map four minutes
after the last successful refresh, so a failed refresh never leaves old
warnings on screen.
Fire hotspots load for the visible area: below zoom 7 they are drawn as a
density grid, from zoom 7 as individual detections. The legend's sensor choice
picks the instrument: VIIRS or MODIS from NASA FIRMS, or Sentinel-3 SLSTR from
EUMETSAT. Detections the instrument rates low confidence (VIIRS and SLSTR low,
MODIS below 30%) are left out of both unless the legend's "Low confidence"
switch is on. MeteoAlarm's European
warnings are drawn with the area shapes MeteoAlarm publishes for redistributors,
and their popup shows the publisher's notice, the issue time and the issuer.
Croatian warnings are drawn with the county outlines of the Croatian State
Geodetic Administration (DGU), whose Open Licence notice joins the map credits
while such a warning is drawn.

### Recreation & specialty

| Overlay               | Shows                                                                                                                                                                                                                                                                                | Data                                                                                                     |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| **Cycling**           | Cycle tracks, lanes, parking, and bike shops                                                                                                                                                                                                                                         | OpenStreetMap (via Overpass)                                                                             |
| **Hiking**            | Hiking trails and mountain shelters                                                                                                                                                                                                                                                  | Waymarked Trails, Refuges.info, OpenStreetMap                                                            |
| **Winter sports**     | Ski areas, pistes, and lifts                                                                                                                                                                                                                                                         | OpenSnowMap                                                                                              |
| **Nautical**          | Sea marks, depths, tides, and water levels                                                                                                                                                                                                                                           | OpenSeaMap and marine agencies                                                                           |
| **Satellite imagery** | A true-color satellite overlay (distinct from the satellite base)                                                                                                                                                                                                                    | NASA GIBS / MODIS                                                                                        |
| **3D view**           | Tilts the camera; close-up buildings rise automatically from zoom 16.5 to 17, including when you tilt by gesture, tinted by their mapped colour or material; notable landmarks appear as 3D models; forests, street trees, lamps, signals, benches and street paint fill in close up | OpenMapTiles-compatible building and land-cover layers; landmark models; street detail tiles (see below) |

#### 3D landmarks

While the 3D view is on and the map is tilted, well-known buildings and
structures appear as low-poly 3D models in place of their extruded box, from
each model's own minimum zoom (13 to 17). Close up, a more detailed version
loads. Models stand on the 3D terrain of the Terrain base map, and share the
3D view's lighting, including night lighting in the dark theme. Clicking a
model opens the building it represents.

#### Forests, street objects and street paint

Close up, the 3D view fills in what the flat map leaves out. Nothing changes on
the flat map. While you navigate with the 3D view on (see
[3D navigation](./directions.md#3d-navigation)), a driving subset stays:
buildings, landmarks, street paint, traffic signals and stop and give-way signs.
Forests, street trees, lamps, benches and pitch markings step aside so the road
ahead stays readable.

- **Forests**: from zoom 16, woods on the base map grow trees, about one every
  11 m, kept clear of roads, buildings and water. Beyond the drawn trees, woods
  turn a deeper green so they still read as forest. Forests work with every
  online base map, because they are planted from the base map's own land cover.
- **Street objects**: street trees and tree rows from zoom 16; street lamps,
  traffic signals and benches from zoom 17. Only objects mapped in
  OpenStreetMap appear, at their mapped size where that is known.
- **Street paint**: from zoom 17 (fading in from 16.5 and with the tilt), roads
  are drawn at their real width with their lanes. Crossings get zebra stripes
  or lines, bus lanes are red and cycle lanes green, and lane dividers appear
  where lanes are marked. Turn arrows appear only where the turn lanes are
  mapped. Trams, rails and foot bridges stay visible on top, and football,
  tennis and basketball pitches show their markings.

Street objects and street paint need the street detail tiles that the
self-hosted tile build produces from your OpenStreetMap extract (see
[Self-hosting map tiles](../guides/map-tiles.md#street-detail)). They work on
top of a self-hosted base map, OpenFreeMap or MapTiler, and cover the area of
your extract. On satellite imagery the planted forests and the street paint
are hidden; mapped street objects stay. Phones draw fewer objects than
computers. Offline map packages and the car screen show neither forests nor
street detail.

#### Lighting in the 3D view

Buildings, landmarks, trees and street objects are lit by one sun. With **Day and night** on (the
default), it comes from the Sun's real direction at the map centre, so the
shading moves through the day and turns with the map. In the light theme the
light warms at golden hour and cools at dusk, then returns to its daytime look
once twilight ends, because the light theme's map colours are day colours; the
dark theme always lights the 3D view as night. On a computer, an overcast
sky at the map centre softens and greys the light. With **Day and night** off,
or while the **Daylight & time zones** layer is open, a fixed light is used.
**Day and night** appears next to the globe toggle while the globe or the 3D
view is on. A soft shadow along each building's base helps it read against the
street.

The models come from two openly licensed collections, each its own integration:

| Provider                  | Models                                                      | Licence                                                   |
| ------------------------- | ----------------------------------------------------------- | --------------------------------------------------------- |
| **Landmarks (Barrelman)** | About 1,850 placements, mostly in the US, some in Europe    | Models CC0; placements ODbL, © OpenStreetMap contributors |
| **Open Landmarks**        | Paris, London and San Francisco; only rights-cleared models | Models CC BY 4.0 or their own licence; placements ODbL    |

When both collections model the same building, a reviewed model wins, then
Barrelman's, then an Open Landmarks draft. The map footer credits the models
that are on screen. Your browser loads everything from your OpenMapX server,
never from the providers.

Operators can disable either provider, or hide individual models with the
**Hidden models** setting of the **3D landmarks** integration (one
`provider-id:asset-id` per line). Offline map packages and the car screen show
the plain 3D view without models.

### Map tools

Two entries in the picker are interactive tools rather than passive layers:

- **Measure**: draw a path on the map to read off its distance and area.
- **Travel time**: paint an isochrone showing how far you can get within a
  time budget. Supports street modes (walking, cycling, driving) computed by
  the first routing engine in the provider order that offers isochrones (built
  in: Valhalla, through the `routing-valhalla` integration; with it disabled the
  tool reports not configured), and public transit reachability computed by MOTIS (rendering a continuous
  estimated surface, with sampled GeoJSON export when explicitly enabled).

:::note[Overlays follow your integrations]
If an entry is missing, check whether its integration is enabled and admitted by
the deployment. If it is listed but empty, check the legend, minimum zoom,
source configuration, coverage, and service health. An empty layer is not proof
that there are no incidents, hazards, or observations.
:::

## Related features

- [Search](./search.md) and [places](./places.md): finding and inspecting
  points on the map.
- [Directions](./directions.md) and [public transit](./public-transit.md):
  routing, which uses some of the same backends as the transit overlays.
- [Street-level imagery](./street-level-imagery.md): the immersive ground-level
  view, which can't be on at the same time as some overlays.
- [OpenConditions](https://github.com/OpenConditions/openconditions): installable
  extension providing road-conditions feeds, hazards, and crowd reporting.
- [Weather](./weather.md) and [mobility data](./mobility-data.md): related
  data-driven features.
