---
title: Weather and tides
description: Check conditions at a place, see radar coverage and tell tide predictions from past observations.
---

# Weather and tides

On desktop, zoom in until the temperature appears near the top left. It describes the center of the map and changes as you pan. Hover over the readings to see the source, or select the **Credits** info icon beside them for the full licence details.

Open a [place](./places.md) and expand **Weather**, which some places list under **Conditions**, for the current weather, the coming hours and the seven days from today in the place's local time. Some sources forecast fewer days. A percentage under an hour is the chance of rain or snow. A missing measurement means the source did not supply it.

Your instance sends the requested location to its selected weather provider. Check the credit to see which one. Bright Sky reports measurements in and near Germany and the forecast for the nearest hour elsewhere. A forecast can describe a larger area than the point you chose.

## Radar and weather alerts

Choose **Layers → Weather**. Radar can still appear when the instance has no key for temperature, clouds, wind or pressure tiles. If the selected tiles are unavailable, check the legend to see whether you are viewing RainViewer radar instead.

[Weather alerts](./map-layers.md#weather-and-hazards) need a separate source. With one, the panel of a [place](./places.md) starts with the official warnings that are in force or announced there, the most severe first. Choose a warning to read the full text, its issuer and when it was issued. Times are local to the place. Countries and states show none, because warnings apply to smaller areas. If no warning appears, the source may be unavailable, so check the issuing agency before you rely on it.

[Air quality](./air-quality.md) uses its own observations and standards.

## Marine weather and tides

At coastal places, check **Marine weather** for available waves, swell and currents. Current speed is in metres per second. The Douglas sea state is estimated from wave height. Open **Credits** to see the model and source for each displayed reading. Waves and currents can have different coverage.

Open **Tides** for the responding gauge, the heights and the times. Times are in the local time of the place, and heights follow your **Units** setting.

NOAA, Fisheries and Oceans Canada and Norway's Kartverket can supply predictions. Pegelonline, for Germany's coast and tidal rivers, and the IOC network supply observations. A recent high or low describes a past event. Check whether a future tide is actually predicted.

## Configure a source {/* #configuring-providers */}

Operators can set the provider order under **Admin → Integrations → Weather**. OpenMapX asks only the first eligible provider, so that a location never goes to a second one. If that provider fails or has no data for a place, no weather appears there. No local weather engine is required. Review the [provider terms and data sent](../guides/integration-directory.mdx#weather-open-meteo), including the noncommercial limit on the free Open-Meteo service.

For OpenWeatherMap, check the forecast integration's API key and the separate Weather Overlay key. Test a place and a map layer independently. Source policy can block a provider even with a valid key.
