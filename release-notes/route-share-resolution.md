---
impacts: [breaking]
---

## What changes

Public share lookup moves from `GET /api/shares/{token}` to `GET /api/shares/resolve/{token}`. Route shares require a version 2 journey on creation and retrieval. The public page at `/s/<token>` and the owner operations keep their URLs.

## Who is affected

API clients that create or resolve shares and people who created unversioned route snapshots with development builds.

## Required action

Update the API and web client together. Regenerate other clients, use the new lookup path and send the version 2 journey payload. Recreate any unversioned route shares. The snapshot envelope version remains unchanged.
