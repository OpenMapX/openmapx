---
impacts: [operator-action]
---

## What changes

The phone app can open downloaded maps and display ongoing guidance when the selected server cannot load. **Try again** returns to the hosted map.

## Who is affected

Operators serving the web app to installed phone clients and maintainers building those clients.

## Required action

Deploy the updated web app and rebuild the phone clients. Allow the service worker to refresh its cached offline page while online so the phone can recognize the fallback even when the requested address stays visible. Existing native downloads need no conversion.
