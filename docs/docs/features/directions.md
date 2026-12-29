---
title: Directions and navigation
description: Plan a route, add timed stops, compare charging options, follow turn-by-turn directions and export a route as GPX.
---

# Directions and navigation

1. Choose **Directions** on a place or open the directions panel. Enter your start and destination as a name, an address, [coordinates or a link from another map](./search.md#what-you-can-search-for).
2. Select driving, motorcycle, cycling or walking. For buses and trains, use [public transit](./public-transit.md).
3. Compare the route cards and check the highlighted path, distance, duration and warnings. Choose **Start** and allow device location to follow a route.

The server sends your trip to a [routing provider](../guides/routing-engines.md). Even a self-hosted instance can use an external service. If a route fails, try **Retry** or **Try with …** to use a different compatible engine when offered. Timed stops and EV plans limit your choices.

A route can start or end away from a place when no suitable road or path leads there, or when the place is outside the region covered by the routing provider. From 300 metres, the panel shows the straight-line distance and a dotted line on the map connects the two. The travel time does not include that distance.

## Save a trip

Sign in, fill in all the stops and choose **Save trip** (the bookmark with a plus). Review the stop coordinates, enter a name and confirm **Save trip**. OpenMapX saves the points you selected, travel mode, times and route preferences. It may route to a verified entrance while keeping the original destination. If OpenMapX cannot verify a stop name or use its source, you’ll see coordinates when you reopen the trip.

If the local place index is temporarily unavailable while OpenMapX checks a stop, the trip stays unsaved. Leave the route open and try **Save trip** again later.

On any device signed in to the same account, open **Saved → Trips** and select a trip. Directions plans it again, so the route and travel time can change. Check the date and time before leaving. Use the pencil to rename a trip or the bin to delete it from your account.

Each account can hold 500 trips. A trip that OpenMapX cannot open still takes up a slot. An older server may only list readable trips and leave the total unknown. Update OpenMapX and try again. [Download your account data](./accounts-and-privacy.md#request-a-copy-of-your-data) to keep a copy before removing an unavailable trip. Check the trip number before confirming deletion. You cannot preview or restore that trip in the app.

## Route options

To compare alternatives, start with just two points. Adding intermediate stops removes alternatives. You can avoid ferries and closures where supported, and highways and tolls when driving. Choose when to leave or when to arrive. With an arrival time, the route cards say when to leave. For a trip with timed stops the timeline shows it. Driving and motorcycle routes also take scheduled restrictions into account where available. They are checked for the moment you leave or, with an arrival time, the moment you arrive, not for the whole drive. On a trip with timed stops, each part is checked in that way. The route card or the EV plan says when a reported closure may still be on the way or could not be checked.

When cycling, select a touring, road, mountain or gravel profile. Preferences for hills, road surfaces and speed depend on the provider. On cycling and walking routes with elevation data, move over the profile to locate a climb on the map.

### Reading traffic information

A delay such as **(+12 min)** compares the same path with and without current traffic speeds. Open **About traffic** to check the source. A green duration indicates current speed data across the route with delay below the display threshold. A normal duration color can mean coverage is incomplete. **Current traffic speeds not confirmed** means some or all speeds could be missing. On a trip with fixed times, current traffic counts only for the part you start now.

Road updates such as closures are checked separately. Seeing congestion on a [traffic layer](./map-layers.md#transportation) does not tell you which speeds went into a route.

## Add and time stops {/* #stop-times-and-dwell */}

Choose **Add stop** below the start and destination, then pick a place. Drag stops to change their order. This control is hidden when planning an EV trip.

Use the clock on a stop to set **Leave after**, **Be there by** or **Appointment at**. Use **Time at this stop** to add up to a day for a visit. For a 14:00 appointment with a 30-minute stay, arriving at 13:45 still gives a 14:30 departure. The same appointment at the start also means leaving at 14:30. Any other time at the start or destination is not counted, and the timeline says so.

Each stop uses its own local time. Check the timeline for waiting, visits, missed deadlines and times that contradict each other. The route card shows travel time alone. To optimize stop order, clear fixed times first. You can keep visit durations. The first and last stops stay fixed.

### Find stops before you start

Open **Stops along the route** under the route cards. The categories depend on how you travel. By car and motorcycle they include fuel, charging and parking. By bike and on foot they include drinking water and toilets, and by bike also bike shops. Results lie within about 1.2 km of the route, or 500 m on foot. Choose a category or open **Chain or category** to look up a chain by name. You can also type a short request such as “coffee on my route”, “Tankstelle an der Route” or “supermarché sur l’itinéraire”. Choose the suggested category to search the route. These phrases do not support opening hours or detour limits.

Select a result to compare the extra time and distance. **Add stop** inserts it in route order and replans the trip. You can have up to ten points including the start and destination.

Search covers the first 1,000 km. A partial result can omit places. Check the detour and opening hours before adding a stop. A nearby station may be across a divided road. Fuel prices show the reported grade and age where available. This search is unavailable on EV plans and trips with scheduled stops or visit durations.

## EV route and charge planning

Choose the electric vehicle option for driving. If you have intermediate stops or an arrival time, OpenMapX asks before removing the stops or changing **Arrive by** to **Depart now**. Choose **Cancel** to keep your trip. A scheduled departure stays in place.

Select a [saved vehicle](./vehicles-and-parking.md), a model from Open EV Data or a custom vehicle. Check battery size, consumption, charging limits and connectors. Set your starting charge, target at charging stops and minimum arrival reserve. Enter the **Outside temperature** when it is cold or hot. Without it, the plan assumes 20 °C and can promise too much range in winter.

If several tariffs apply to the same charge in different currencies, OpenMapX leaves out the estimate for that stop and the trip total. Check the tariffs in the station details. If you enter a home electricity price and every stop has a known price, the plan shows a total for each currency.

Use one start and one destination. The planner selects charging stops. It needs Valhalla and a charging-site provider such as [OpenConditions](../administration/community-extensions.md#example-openconditions). If no charger data appears, check coverage with the operator before changing your reserve.

To limit charging stops to your **Preferred networks**, select **Only route to these networks**. If none of their chargers are in range, choose **Route without the network restriction** to try other networks for this plan. Your saved preference still applies when you change the trip or vehicle.

The plan leaves out chargers that are private or need a permit, and those with parking kept for others, such as employees or taxis. It also leaves out chargers that by their stated hours are closed at any time while you would charge. A stop marked **Customers only** belongs to a place such as a shop or hotel. Check that you may charge there before you rely on it. The way through the stops can take longer than first planned. A stop marked **May be closed while you charge** may then no longer be open.

The planner can suggest charging past your target to reach the next charger or your destination. When no charger lets you keep the minimum arrival reserve, the plan arrives with less and says so. OpenMapX also checks the way through the chosen stops leg by leg. If your car cannot make one of the legs, you cannot start the plan.

Review the **Charge on arrival** and the driving and charging times. The plan names the temperature it was worked out for. If the rate changes during a charging stop, the plan shows the range of rates used for the estimate. Select each stop to check compatibility, available power, status and tariffs. Availability can change before you arrive. The plan reserves no charger, and estimated costs exclude parking after charging.

Choose **Start** to follow the plan as a drive with the charging stops along the way. This needs a plan that reaches your destination with at most eight charging stops. OpenMapX does not read your battery level and keeps the planned stops, so check your remaining range as you go.

The arrival time you see and [share](#share-your-arrival) includes planned charging. The remaining driving time excludes charging. If a single charge takes more than 24 hours, navigation keeps the stop but leaves that charge out of the arrival estimate.

OpenMapX uses your position to tell when you reach and leave a charger. It counts down the planned stay from your arrival, even if you change the route ahead. Leaving early or skipping the stop removes any unused time. A poor GPS signal can affect when the countdown starts or ends.

## Turn-by-turn navigation

The banner shows your next maneuver. Watch for exit numbers, lane guidance and posted signs. While you drive or cycle, the speed that your device measures is shown above the trip details, beside the speed limit if it is known. Speed limits and alerts depend on the map and a connection. Prompts can refer to a landmark or traffic light. Looking up landmarks can send turn locations to an OpenStreetMap query service.

When you start, the banner and the voice tell you which way to set off, for example "Walk north on Lindenstraße". On foot, the banner keeps this for the first metres, and you get it again when a new route begins. By car, motorcycle or bike, you get it only while you stand still at the beginning of the route. If the first turn is very close, you hear that turn instead. Near a stop on the way, the banner also shows how the route goes on from there.

**Speed-camera alerts** are off by default. You can turn them on in the navigation settings. OpenMapX checks the countries along your route as you approach a camera. Alerts stay off where warnings are restricted and may be skipped near a border or when the map cannot reliably identify the countries along that stretch.

On a trip with stops, the banner and the voice announce each stop in English and German, with its side of the road if the routing engine reports it. This needs an engine that names the arrival at each stop, which BRouter does not.

When you drive and your instance can route with current traffic speeds, OpenMapX plans again from your position about every five minutes. It updates the arrival time and offers another road if that has become much faster. The offers need OpenMapX on the screen, and you can turn them off in the navigation settings.

<span id="3d-navigation" />Use the navigation menu to adjust voice guidance, timing and screen wake settings. Pan to look ahead and recenter to follow your position again. On a trip with stops, **Stops** lists the ones ahead with their distance and arrival time. Remove a stop there to drive on without it. Arrival times include the visits you planned on the way. Changing **Avoid motorways**, **Avoid tolls** or **Avoid ferries** in the navigation settings plans the rest of the trip again and is kept for later reroutes. **Overview** shows the whole route north-up. **3D view** brings the camera closer on driving and motorcycle trips and remembers your choice.

If you leave the route, OpenMapX tries to replan from your location and keeps the stops you have not reached yet. Repeated reroutes can pause briefly. On a ferry crossing it allows for a ship that sails beside the line on the map, by more the farther the ship is from the harbours. The map shows where the ship really is. It looks for no faster route or way around a closure before you land. In a tunnel or another gap in reception, the displayed position can advance along the route for up to two minutes without a new location fix. [Download map coverage](./offline-maps.md) before losing connectivity. Offline continuation cannot plan an arbitrary new route.

When you drive, a new route starts in your direction of travel if your device reports it and a road there allows it. With **Avoid closures and incidents** on, OpenMapX also looks for a route around a closure that appears ahead.

If you end a drive within 1 km of its destination, OpenMapX offers to [save your parking spot and guide you on foot](./vehicles-and-parking.md#parking-near-your-destination) from there.

### Search for a stop along your route

Use **Search along route** to look up to 25 km ahead. **By road** shows a detour calculated using your remaining itinerary. A straight-line estimate cannot establish road access. Check whether the entrance is known. **Add** replans from your current position and keeps your other stops in order.

### Share your arrival

While you follow a trip on the road or by public transport, sign in, open the navigation menu and choose **Share arrival → Create link**. Anyone with the link sees the name of your account, where you are, how you travel, where you are going and when you will arrive. They need no account.

Navigation and the shared link stop showing an arrival estimate if a service you still need is cancelled or skips your boarding or alighting stop. The estimate also disappears while OpenMapX warns that you may have got off elsewhere or after it reroutes the final walk. People with the link can still see your position.

A sign next to the button that ends navigation shows that you are sharing. Open **Your arrival is being shared** in the menu to find the link again or to choose **Stop sharing**. Sharing also ends when you arrive, end the trip, sign out or share another trip. If you change accounts during a trip, sharing ends and the trip goes on. If OpenMapX offers to resume an interrupted trip that you shared, resuming shares it again and discarding it ends sharing.

Your device sends its position about every 20 seconds, in the installed app also with the screen locked. If it loses its connection, people with the link see your last known position and its time for up to an hour. The same applies if you choose **Stop sharing** while the server cannot be reached: your device sends nothing more, and OpenMapX tells you that the server has not confirmed it. The server keeps only the latest position, in memory, and never writes it down. If the server restarts, sharing ends, and OpenMapX asks whether you want to share again.

## Sharing a route

Sign in and choose **Share → Create share link** for a ground or transit route. Review the stop coordinates before creating the link. Anyone with the link can read those points, travel mode, times and route preferences. OpenMapX also shows place identifiers, verified names and entrances where the source allows it. Your saved trip name and personal notes stay private. Check appointments, visit durations and accessibility settings before sharing.

Choose **Open in OpenMapX** to plan the trip from those inputs. The path, transit connections and travel time can change.

The link has no automatic expiry and counts toward your limit of 100 stored links. Rotate or delete it in **Account settings → Shared links** to revoke the old URL.

## Save a route as a file

Open the **Details** of a driving, motorcycle, cycling or walking route and choose **Export as GPX** to take it to a GPS device or another app. The file holds the path as a track, which the device follows as planned, and every stop as a waypoint. It includes heights where the routing provider supplies them. The map data is credited in the file. You can also [open the file in OpenMapX](./map-layers.md#your-own-files).

In the phone app, [choose where to save the file](../overview/using-openmapx.md#save-files-from-the-phone-app) or which app opens it.

## Flights and rides {/* #flights-a-deep-link-not-live-data */}

In flying mode, check the proposed airports and select a search engine. The API builds a link from your trip details. The external site receives the supported fields when you open it and supplies schedules and prices.

In ride mode, check which pickup and destination details will transfer. Published fares can be estimates. Quotes can expire while you compare routes. The external app or site handles booking. The instance may show a single provider because comparison rights vary.
