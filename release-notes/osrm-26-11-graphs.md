---
impacts: [breaking, operator-action]
---

## What changes

OSRM moves from 26.10 to 26.11. OSRM reads only graphs built by the same monthly release, so it refuses every graph built before this update.

## Who is affected

Installations that run the managed OSRM service, and operators who move OSRM graphs between instances.

## Required action

Take OSRM out of the selection before updating. Otherwise it keeps restarting on the old graph and the whole update rolls back. Rebuild the graph after the update and then start OSRM again, with your own region:

```bash
openmapx services stop osrm
openmapx services disable osrm
openmapx compose render
# Apply the OpenMapX update, then:
openmapx services enable osrm
openmapx services build osrm --region europe/germany
openmapx services start osrm
```

Transfer bundles exported before the update can no longer be used. Rebuild the graph on the exporting instance and export it again once both instances run the same OSRM image.
