---
impacts: [operator-action]
---

## What changes

OpenMapX now sends OpenWeatherMap at most 32,000 requests a day, across all visitors and API replicas. Weather map tiles and forecasts count together, also when they use different keys. Once the limit is reached, new tiles and OpenWeatherMap forecasts are unavailable until it resets. Tiles are also kept on the server for ten minutes, so many viewers of the same area cost one request.

## Who is affected

Installations with an OpenWeatherMap key that send more than 32,000 requests a day.

## Required action

The default fits the free plan of 1,000,000 requests a month. With a larger plan or separate accounts for tiles and forecasts, set `OPENWEATHERMAP_DAILY_REQUEST_LIMIT` in the deployment's `.env` and recreate the API container.
