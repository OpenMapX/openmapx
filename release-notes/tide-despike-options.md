---
impacts: [breaking]
---

## What changes

`despikeSeries` from `@openmapx/integration-sdk/knowledge` takes an options object in place of `maxDeviation` and `window`. It now keeps the largest set of readings that forms a curve. The previous version also removed good readings from steep, hourly or interrupted tide curves.

## Who is affected

Extension developers whose backend code calls `despikeSeries`. Operators and visitors need to do nothing.

## Required action

Replace `despikeSeries(samples, maxDeviation, window)` with `despikeSeries(samples, { maxDeviation, maxBend, maxRun: window })`. `maxDeviation` is how far a reading may lie off the curve, in the unit of the samples. `maxBend` is how far the curve itself may bend away from a straight line, in that unit per hour squared. For tide levels in metres, `{ maxDeviation: 0.25, maxBend: 0.5 }` is a good start. `maxRun` is the longest run of readings that may be spikes and defaults to 5.
