---
impacts: [migration]
---

## What changes

Signed-in users can save a trip in Directions and open it under Saved → Trips on another device. Opening the trip plans a fresh route. The account export includes saved trips.

## Who is affected

Instances that store account data and people who choose Save trip.

## Required action

Apply migration `0026_saved_journey` as part of the normal upgrade. It creates an empty table. Existing saved places and lists need no conversion.
