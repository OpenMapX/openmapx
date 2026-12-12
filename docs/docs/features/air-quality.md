---
title: Air quality
description: Check the air-quality index at a place and read raw concentrations on the station map.
---

# Air quality

## Air quality at a place

Expand **Air quality** below **Weather** in a place panel. This loads observations for the selected location. Check the time, distance and source. A forecast grid cell and a roadside monitor can give different results for the same area.

The headline uses a regional index when the source provides enough information. A raw reading can appear on its own if the index needs more observations. Missing readings tell you nothing about whether the air is clean.

Use the comparison menu to request another standard. It leaves the local headline in place. The **48-hour forecast** loads separately. Gaps can mean the source publishes only daily categories, or that a provider could return only part of the forecast.

### Regional differences

The supported methods include US EPA AQI, European AQI, UK DAQI, India NAQI, China's HJ 633-2026 and published Canadian AQHI. Coverage varies. Open-Meteo's own indices carry the provider's label.

- In the UK, the nearest UK-AIR station within 25 km can supply a preliminary Daily Air Quality Index from 1 to 10. Conditions at the station can differ from yours.
- In Canada, Environment and Climate Change Canada can supply a community observation and forecast within 100 km. The feed cannot confirm coverage of the selected point or distinguish the wildfire variant for each record. The panel shows that community separately.

## Read the monitor map {/* #air-quality-monitor-map */}

Open **Layers → Air quality** and zoom to level 5 or closer. Choose a pollutant in the legend, then select a station. The layer starts with PM2.5. Check the measurement interval, freshness, station type, quality flags and provider.

The colors show **concentrations in µg/m³**. They have no common health meaning across pollutants. The color scale stops at 100, but the station panel still shows higher values. Readings in parts per million or billion are excluded from this scale.

The layer can show up to 2,000 markers. Zoom in if the legend reports a limit. After a failed refresh, the map may keep older observations and their credits with a warning. Check the source time before using a reading.

For health advice and official warnings, use the local public health agency. Developers can check the [measurement and index rules](../developer/air-quality-integrations.md).
