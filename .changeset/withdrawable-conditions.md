---
"@openmapx/integration-sdk": minor
"@openmapx/web-sdk": minor
---

A road-conditions provider can offer `getEventsFor`, which is told whether the conditions are for display, alerts or routing (`ROAD_CONDITION_USES`, `RoadConditionUse`). Weather and hazard records can say with `expiresAt` until when they may be shown without a newer answer. An isochrone says with `liveTraffic` that it was made with the traffic of the moment, and a condition in the Web SDK with `unconfirmed` that it was reported and not confirmed. All are optional.
