---
impacts: [breaking, operator-action]
---

## What changes

Prepared data bundles and build records require version 2 source and output fingerprints. Only TileServer GL, OSRM, OTP and Pelias use this format.

## Who is affected

Operators transferring built data between hosts.

## Required action

Rebuild artifacts with missing fingerprints. Configure MOTIS credentials and run transit sync on the destination.
