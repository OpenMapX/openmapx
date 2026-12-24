---
impacts: [breaking, security]
---

## What changes

Public requests have tighter limits, so that one request cannot keep the API busy:

- Place search accepts a filter of at most 32 KiB and refuses a filter or text that becomes too large a map query.
- Electric vehicle planning accepts only realistic vehicle figures, sent as numbers, and known connectors. It compares at most 100 charging sites for each stop.
- Neighborhoods, hiking and winter sports measure the area a request covers, also when its edges are reversed or it crosses the date line.
- Reading a restaurant's website and checking a transit feed take time in proportion to their size.

Colors from transit, sharing and ride providers are used only when they are hexadecimal values. The web app's service worker stores only the public files it needs and removes older caches. After signing in, people always return to a page of the same site.

## Who is affected

Every installation. Custom clients are affected if they send larger filters, vehicle figures as text or figures outside the accepted range. Vehicles saved with such figures need new ones before their next plan.

## Required action

None for operators. Correct custom clients that receive `400` or `413`.
