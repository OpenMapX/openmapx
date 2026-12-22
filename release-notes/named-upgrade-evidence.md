---
impacts: [breaking, migration, operator-action]
---

## What changes

The first beta requires an empty database. Each subsequent beta supports its previous published beta and any additional versions qualified for a direct upgrade. Registry digests follow the same checks as named channels. The release workflow verifies the complete SQL lock and requires readiness schema 2 with evidence for every supported origin.

## Who is affected

Instance operators upgrading a named release and maintainers preparing or promoting a release.

## Required action

Install the first beta separately from pre-beta data. Keep a verified backup. When an update names an intermediate version, select it explicitly and check the release ID and digest again before applying it. Never try to reverse a migration by replacing the images. Maintainers must record each tested origin and its canonical digest in the candidate’s readiness evidence.
