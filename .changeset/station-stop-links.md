---
"@openmapx/integration-sdk": minor
---

`TransitCapabilities.stationBoards` tells OpenMapX that a stop's departures and
arrivals cover the stops of the same name beside it, so it asks for only one of
them. `Departure.stopPosition` says where the departure's stop is, and
`Place.localAliases` lists the other local names of a place. All are optional.
