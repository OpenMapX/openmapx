---
impacts: [operator-action]
---

## What changes

Data Manager starts without a transit region. Regional sync, staleness checks and feed-proxy reloads stay off until you select countries or feeds. Selecting MOTIS includes the Transitous runner.

## Who is affected

Operators who set a transit region only to start Data Manager, or who use the runner without selecting MOTIS.

## Required action

If you do not prepare local transit data, remove any placeholder `TRANSITOUS_COUNTRIES` or `MOTIS_FEED_ALLOW_LIST` from `infra/docker/.env` before applying the update. If you need the runner without MOTIS, select it explicitly with `openmapx services enable transitous-runner`. Existing MOTIS installations need no change.
