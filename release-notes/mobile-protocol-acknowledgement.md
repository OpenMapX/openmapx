---
impacts: [breaking, operator-action]
---

## What changes

The phone app requires the server to acknowledge its protocol before offering to add it. A plain health response no longer passes this check. Ordinary health probes without a protocol header are unchanged.

## Who is affected

Operators of servers used with the phone app and users adding those servers.

## Required action

Update the API and web page together before users add the server. Forward `X-OpenMapX-Mobile-Protocol` to `GET /health` and bypass proxy caches for this route. Check that the response includes the requested version as a number in `mobileProtocol`. If the phone is older, update the app. If the server is older, contact its operator or choose a compatible server.
