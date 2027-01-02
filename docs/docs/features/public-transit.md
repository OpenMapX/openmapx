---
title: Public transit
description: Plan a journey, read a departure board and change connections during navigation.
---

# Public transit

## Planning a journey

1. Open **Directions**, choose transit and set your starting point and destination.
2. Choose when to leave or arrive. A departure time follows the clock where the trip starts, an arrival time the clock at the destination. The connections also show each stop's local time.
3. Compare walking distances, transfers, platforms and alerts. Select a journey to see its legs and check the destination shown on the vehicle.
4. To follow the journey, start navigation and allow location access.

With **Depart now**, OpenMapX searches again once the first journey has left. The journey you selected stays in the list.

When timetable data is at least two minutes old, look for its age on the journey card or in **Details**. For plans with live predictions or no timetable timestamp, **Timetable retrieved** tells you how long ago OpenMapX fetched the result. **Live updates unavailable** during navigation means the selected journey is still available but its times may have changed.

A timetable can be available without live departures, prices or accessible routes. Your instance may send the trip to a [hosted planner](../guides/transit-engines.md). Confirm important connections with the transport operator.

To keep a journey for later, open its **Details** and choose **Add to calendar**. Open the saved file with your calendar app. The event lists each ride with where you get on and off, known platforms, and the walks between them. It holds the times known now, so check the journey again before you leave. In the phone app, [choose where to save the file](../overview/using-openmapx.md#save-files-from-the-phone-app) first.

### Route options

Select vehicle categories to restrict modes or leave the selection empty to allow all. **Fewer transfers** and **Less walking** reorder the available journeys. Wheelchair routing requests accessible paths where the planner supports them. Confirm any missing accessibility information before traveling.

With **Own bicycle**, select **Take bicycle aboard transit** to look for rides that allow bicycles. Most timetables do not say whether they do. If no ride allows them for certain, the journeys found are marked **Bicycle transport not confirmed**. Ask the operator before you travel.

**Regional/local** and the **Deutschlandticket** filter use service categories. Check ticket validity with the operator. Switching to an alternative connection can change the walk, transfers and fare information.

For a trip with intermediate stops, set each stop's time or stay duration. Check each segment. If no journey appears, try nearby stops, another departure time or fewer optional restrictions. Keep any accessibility requirements you need.

### Open a connection from DB Navigator

Share a connection from DB Navigator to OpenMapX. This works with the native app and, on Android, with the installed web app. In a browser, copy the shared text and paste it into the search bar.

OpenMapX reads the German text with its date, trains, stations and times, looks up every train in the timetable of your instance and opens the matching journey in **Directions**. A booking link without this text does not say which trains it means. Connections with a walk between two stations are not recognized. If the journey is not found, the timetable may not cover that date or operator.

## Departures, stops and alerts {/* #departures-stops-and-alerts */}

Open a station to see departures and arrivals. The board may combine nearby stops with related names. Check the stop printed beside each line. If your bus is missing, search for its stop directly. Open a departure to see the service details.

Alerts that operators publish for the next departures appear above a station's lines, unless they start more than a day later. They keep the operator's language. Select an alert's text to read all of it. A journey shows the alerts that apply while you ride. Many operators publish none, so a missing alert does not confirm normal service.

**Scheduled time** means the time comes from the timetable. A prediction can be earlier or later. **Times may have changed** means the reported live data was over 90 seconds old when fetched. Some providers supply no update time. An absent warning cannot confirm freshness.

If a refresh fails, the last times may remain on screen with a warning. A partial board can omit departures. Retry or check the operator's board. Check the station signs if platform numbers differ. In the Rhine-Ruhr region, an optional live feed can add assignments to journey details and navigation even when the planning card has none.

## Transit navigation

Follow the walking directions to your stop. Choose **I'm on board** when you board and **I've got off** when you leave. You can undo the last confirmation for two minutes.

If the same vehicle continues as another service, choose **Stay on board**. If you see **Check your train section**, the train may split. Check the destination on your carriage. At the stop where the service changes, choose **I'm in the right section** to follow the next part of your journey. Without a reliable location, the button appears at the expected arrival time.

Your location alone cannot identify the service you boarded. When the signal drops, check the next stop yourself. The installed app also schedules a get-off reminder for about three minutes before arrival, or for the departure from the stop before yours if that is later. It is a time estimate. In a browser, keep the page open to hear the prompts. After a reload you can [resume the trip](./offline-maps.md#offline-navigation).

If the operator reports that your service will skip the stop where you plan to board or get off, OpenMapX replaces the instruction with a warning and cancels any pending get-off reminder for that stop. With voice guidance on, you also hear about the skipped stop, a cancelled ride, a delay that may cost you a connection and serious service alerts on your trip.

If a recent location shows you’re still approaching your stop after the expected arrival time, OpenMapX checks whether you still have time to walk to your connection. Without a reliable location, it uses the expected arrival. Once OpenMapX detects your arrival, it counts the walk from then, even if you haven’t confirmed getting off. If the connection is at risk, **Next option** shows the earliest suggested departure you have time to reach. OpenMapX uses the walking time to that departure when available. Otherwise it uses the walking time in your original transfer.

You can [share your arrival](./directions.md#share-your-arrival) with people who wait for you.

Choose **Alternatives** to open **Find alternatives**. While riding, this previews onward connections from the planned stop. If your service skips that stop, search from your current location after getting off. Choose **Use this journey** to switch. This also keeps accessibility requirements when a walking leg needs to change.

## Live vehicles on the map

Open **Layers → Live transit** to see available vehicle positions. Select a vehicle to see its destination, its next stops and any delay. A paler vehicle has an estimated position: it stands where the timetable and known delays place it.

A scheduled departure may have no vehicle position. If the map is empty, check the stop's board.

## Schematic transit map

Open **Layers → Schematic transit map**. In the legend, choose a geographic, octilinear or radial layout and one rail network. Buses and ferries are excluded. Switching on **Transit lines** turns the schematic layer off.

The University of Freiburg's LOOM service renders OpenStreetMap rail data. The diagram shows the network. Use the departure board for actual service and disruptions.

<span id="configuring-transit" />For operators, [configure transit providers](../guides/transit-engines.md) for your region. <span id="how-the-orchestrator-works" />If the wrong provider answers, check [how OpenMapX chooses a provider](../developer/transit-integrations.md#how-the-orchestrator-picks-a-provider).
