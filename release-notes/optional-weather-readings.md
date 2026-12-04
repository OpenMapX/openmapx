---
impacts: [breaking]
---

## What changes

Weather forecasts and the extension SDK now allow missing ancillary readings.
Hourly precipitation probability/amount, wind speed/direction, cloud cover and
pressure are optional, as are daily precipitation sum and maximum wind speed.
Current conditions also allow absent day/night information. Missing properties
are omitted, never replaced with null or zero. Incomplete daily aggregates are
omitted. Temperature, condition code and time/date remain required.

## Who is affected

Weather API clients, weather provider extensions and weather UI extensions must
handle absent properties. The in-tree providers and web UI preserve absence.

## Required action

Update clients to omit missing rows and chart series, retain chart gaps, and avoid
interpreting absence as dry weather or calm wind. Providers must omit unpublished
readings. Omit forecast steps without required values and decline when no steps
remain; decline current conditions without required temperature or condition data.
Icons use solar position at the requested location and weather time when the
source does not identify day/night. This is display logic, not a provider reading.
No data migration or compatibility mode is provided.
