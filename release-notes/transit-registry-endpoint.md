---
impacts: [breaking]
---

## What changes

The API no longer exposes the dynamic transit provider registry through `GET /api/transit/registry`.

## Who is affected

Clients that read this diagnostic endpoint. Transit routing and the public ID scheme list are unchanged.

## Required action

Remove calls to the registry endpoint before updating. There is no replacement registry dump.
