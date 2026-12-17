---
impacts: [breaking, operator-action]
---

## What changes

OSRM graph transfers now require a build record with source credit, extract date and bounds, graph format, space requirement and publisher. Older OSRM bundles cannot be imported. Import asks for confirmation and checks the OSRM image in the applied configuration.

## Who is affected

Operators who move OSRM driving graphs between instances, including automated imports.

## Required action

Select OSRM and apply the same OSRM image on both instances. Rebuild the graph from an extract with a replication timestamp and bounding box, then export it again. Allow twice the unpacked graph size plus 64 MiB free on the destination. Obtain the printed SHA-256 separately and pass it to `openmapx data import` with `--sha256`. Use `--yes` for unattended imports. See [Building on another host](https://docs.openmapx.org/install/preparing-data/#building-on-another-host).
