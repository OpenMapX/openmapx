---
impacts: [operator-action]
---

## What changes

Each OpenWeatherMap key now has a daily limit of 32,000 requests, shared by all visitors and API replicas. Weather map tiles and forecasts that use the same key count together. Once the limit is reached, the tiles stop until it resets and forecasts come from the next configured weather provider. Tiles are also kept on the server for ten minutes, so many viewers of the same area cost one request.

## Who is affected

Installations with an OpenWeatherMap key that send more than 32,000 requests a day.

## Required action

The default fits the free plan of 1,000,000 requests a month. With a larger plan, set `OPENWEATHERMAP_DAILY_REQUEST_LIMIT` in the deployment's `.env` and recreate the API container.
