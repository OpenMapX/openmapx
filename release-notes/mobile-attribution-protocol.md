---
impacts: [breaking, operator-action]
---

## What changes

The phone, web page and native API use mobile protocol 4 to preserve provider credits in navigation and vehicle results. A protocol 3 phone cannot negotiate with the new page. The new API rejects its native requests with HTTP 426. A protocol 4 phone also needs an updated server. Ordinary browser requests without a mobile protocol header are unaffected.

## Who is affected

Operators serving the mobile app and people using phone navigation, downloaded maps or Android Auto need compatible builds. The car map negotiates credit support separately.

## Required action

Prepare the matching phone build and confirm its availability before switching the web page and API together. Tell phone users when to update and have them finish active trips before the switch. Check search, a route preview and live journey refresh with the matching versions. If an old phone reports that an update is required, update the app. If a newer phone cannot connect, update the server. A rollback must restore a compatible set of builds. A server rollback alone leaves updated phones incompatible.
