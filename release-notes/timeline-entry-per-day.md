---
impacts: [breaking]
---

## What changes

The timeline's answer for one day changes in three ways:

- `continuationOfDate` is removed from journeys. `startedAt` says when a journey began, also on an earlier day.
- The `id` of an entry begins with its kind: `visit-12` and `journey-12` instead of `12` for both. The features of `map.tracks` and `map.visits` use the same new IDs. Dawarich numbers visits and tracks separately, so one number could mean either.
- A visit that also covers another day carries `dayDurationMinutes`. `dayDurationSeconds` and `dayDistance` are now also there on the day a journey begins. All of them count only the part on the requested day. `durationMinutes`, `durationSeconds` and `distance` still count the whole entry.

## Who is affected

Custom clients that read `GET /api/timeline/day/{date}`. The web app and the phone apps use the new answer, and nothing stored in OpenMapX or Dawarich changes.

## Required action

None for operators. Custom clients must stop reading `continuationOfDate` and must remove the prefix where they need Dawarich's own number.
