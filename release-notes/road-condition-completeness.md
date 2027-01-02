---
impacts: [breaking]
---

## What changes

Incomplete road condition results are marked as such and cannot establish a clear road. Retained road observations still require permission to use their data.

## Who is affected

Clients that read road conditions from the API.

## Required action

Treat HTTP 503 as unavailable and partial or truncated road results as incomplete.
