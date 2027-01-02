---
title: Mobility and live data
description: Find charging, fuel, parking, shared vehicles, webcams, and current road information.
sidebar_position: 9
---

# Mobility and live data

OpenMapX can show places and vehicles with current information, such as charger availability, fuel prices, parking occupancy, or available shared bikes. The sources enabled by the instance operator determine coverage and which categories appear. A location without a live value is not a promise of availability.

## Find a service nearby {/* #what-you-get */}

Choose a category in the bar above the map to search the visible area. Select a marker to open its details. After moving the map, use **Search this area** to request results for the new view.

| Category     | Available details depend on the source                                             |
| ------------ | ---------------------------------------------------------------------------------- |
| EV charging  | Connectors, power, operational status, tariffs, and live charge-point availability |
| Fuel         | Station information and prices by fuel grade                                       |
| Parking      | Facilities, Park & Ride sites, and free-space counts                               |
| Bike sharing | Docked or free-floating bikes, available bikes, and free docks                     |
| Car sharing  | Stations or vehicles, availability, and published pricing                          |
| E-scooters   | Available vehicles and operator no-ride, no-parking, or slow zones                 |
| Webcams      | Traffic or scenic still images and, where offered, video                           |

An open panel uses the same [place information](./places.md) as other map results, with additional details for that category. Filters depend on the selected source; charging can expose connector, speed, or available-now filters, and parking can show only car parks open now, for example.

A webcam can have several views. Offline or outdated cameras appear dimmed. With **Local queries only** on, the panel hides external stills and players. When the panel receives that setting, it closes any open player. You must allow the player again if the setting changes back.

When external requests are allowed, OpenMapX fetches stills through its image proxy and refreshes them while the panel is open. If you choose **Load media**, your browser connects directly to the player or stream provider.

## Check rental areas

When a bike, scooter or car operator publishes area rules, look under **Rental areas** in the results panel. Choose a rule to check where you can start, ride or return a vehicle. **At stations only** means you need to return it to a station. A missing rule or **Not specified** does not confirm permission.

A rule marked **Entire map view** applies throughout the visible area for that operator. The map shows local zones with a light fill and outlines boundaries that continue beyond the screen. Select a zone or its boundary to read the rule, or select a station area to open the station. The switch hides the areas while keeping vehicle and station markers visible.

## Read road information

The [Road conditions overlay](./map-layers.md) includes information about the road itself, alongside incidents:

- Message signs show their current pages and publication time. A blank or failed sign is marked accordingly.
- Road-weather stations show available surface and air observations. Check the measurement time and any offline, stale, or suspected-fault notice.
- Maintenance vehicles can show their current task and a short recent trail. Coverage and reporting frequency depend on the source.
- Border crossings can show queues by direction and vehicle class, with reported waiting times, open lanes, and observation times.

Use each layer's legend to interpret its symbols. A missing observation, an empty viewport, and a source failure are different states; none establishes that a road is clear or a service is available.

## Sources and freshness {/* #how-it-works */}

A category can combine several providers. Results carry source credits and freshness information so you can check who supplied a value and when it was reported. The displayed source time can differ from the time OpenMapX fetched the response. Cached or delayed observations can remain useful, but should not be read as a live guarantee.

Shared vehicles use operator feeds. Categories such as charging, fuel and parking need a compatible provider, for example the [OpenConditions extension](../guides/openconditions.md). Without one, a charging or filling station you find through search still shows the connectors, power and fuels recorded in OpenStreetMap, but no live availability or prices. Operators can [check integration health](../administration/integrations-administration.md) and [regional coverage](../administration/coverage-freshness.md) separately.
