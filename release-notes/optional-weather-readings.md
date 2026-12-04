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
readings and decline when required temperature or condition data is unavailable.
No data migration or compatibility mode is provided. No package version change
is needed before the SDKs' first publication; both SDKs use the repository's
unpublished-package exception to Changesets.
