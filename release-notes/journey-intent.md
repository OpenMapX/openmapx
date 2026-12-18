---
impacts: [breaking]
---

## What changes

Route links can carry transit preferences, appointments and place identifiers. Existing route links still open. Browser navigation now saves the planned destination separately from the active leg. A browser session saved by the previous version cannot resume after the update.

## Who is affected

People with guidance in progress in a browser and people starting navigation in an older installed app connected to an updated server.

## Required action

Finish active browser guidance before updating, or start the route again afterwards. Update the installed app and server together to mobile protocol 2. A protocol 1 app can still display the map and plan routes on the updated server, but it prompts for an update before navigation. Native API requests from the older app receive HTTP 426. Check stop labels, times and accessibility preferences before sharing a link.
