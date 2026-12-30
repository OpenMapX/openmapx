---
impacts: [breaking]
---

## What changes

A component of `EnergyTariff` in `@openmapx/integration-sdk` can have the type `congestion_time`: a price per hour for the time an operator counts its charging site as busy. `EnergyTariffRestrictions` can hold the battery levels (`minVehicleSocPct`, `maxVehicleSocPct`) and the shares of the site in use (`minCongestionPct`, `maxCongestionPct`) an element applies between, all in percent. OpenMapX shows the fee and says where a planned cost leaves it out.

## Who is affected

Extension developers whose code handles every component type of a charging tariff, for example in a `switch` or a `Record` keyed by the type. Extensions that only provide tariffs keep working. Operators and visitors need to do nothing.

## Required action

Add a case for `congestion_time`. Do not add it to a cost, as nobody knows ahead how busy a site will be. If your code picks the price that applies to a charge, check the four new limits too.
