---
impacts: [operator-action]
---

## What changes

Administrators can approve these services again. They were shown as **Operation unavailable for this integration**, and their requests were refused:

- Entur for Norway: journeys, stops, live vehicles, disruptions and address search
- Transport for London
- Station search with the DB RIS::Stations API
- Airports from OurAirports, for search, airport details and the airports layer

## Who is affected

Installations that want to use one of these services. Nothing is sent without an approval.

## Required action

To use a service, open **Admin → Settings → Data use → Approved source IDs** and select it: `entur-journey-planner`, `entur-vehicles`, `entur-nsr`, `entur-geocoder`, `entur-live-vehicles`, `entur-live-situations`, `tfl`, `db-ris-stations` or `ourairports`. Transport for London and DB need their key first. For Entur, set **ET-Client-Name** to a name for your own installation.
