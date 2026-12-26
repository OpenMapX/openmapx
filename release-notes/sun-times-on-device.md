---
impacts: [breaking]
---

## What changes

OpenMapX works out sunrise, sunset and twilight on the reader's device. The built-in integration `knowledge-sun-time`, which asked sunrise-sunset.org for them, is removed, and with it `GET /api/integrations/knowledge-sun-time/times` and `GET /api/integrations/knowledge-sun-time/timezone`.

## Who is affected

Only people whose own scripts or apps call one of these two routes. The web app and the phone app need no change.

## Required action

Work out the times in such a script with an astronomy library, or ask a service for them directly. For the time zone at a pair of coordinates, use a time zone boundary library. Instances need no change: a stored setting of the removed integration has no effect.
