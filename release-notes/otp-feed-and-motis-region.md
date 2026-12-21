---
impacts: [operator-action]
---

## What changes

OpenTripPlanner graph builds keep feeds with colliding staging names separate. A combined street and transit refresh stops if MOTIS would use a different regional extract from the one downloaded for the refresh.

## Who is affected

Operators who built an OpenTripPlanner graph from feeds such as `city.zip` and `city.gtfs.zip` in the same directory, or changed their MOTIS region while Data Manager was running.

## Required action

If feed names collided in a previous build, verify both source archives against the originals. Restore any overwritten archive from a trusted copy or download it again before rebuilding the graph. Upgrading cannot recover overwritten data.

After changing the MOTIS region, let active jobs finish and run `openmapx services start data-manager`. Check the region with `openmapx data update --preview` before the next refresh.
