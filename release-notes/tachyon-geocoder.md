---
impacts: [breaking, operator-action]
---

## What changes

The optional Tachyon geocoder reserves the service ID `tachyon`. Photon remains the preferred engine when both services are selected.

## Who is affected

Extensions using the ID `tachyon` for a package or component must change it. Existing Photon installations need no configuration change.

## Required action

Rename conflicting IDs and update their references before upgrading. To opt in to Tachyon, prepare a country index first. With Tachyon alone, review any configured Photon endpoint because it can receive searches on errors or empty results. Public Photon is never added as an alternate.
