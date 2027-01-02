---
title: Directions and navigation
description: Plan a route, add timed stops, compare charging options, follow directions or share your arrival.
---

# Directions and navigation

Your map may send the start, destination and stops to another service. Check the instance's privacy page before entering private addresses.

1. Choose **Directions** on a place or open the directions panel. Enter your start and destination by name, address, [coordinates or a link from another map](./search.md#what-you-can-search-for). Choose a suggestion for each one. If you type over a stop you already chose, the route returns once you choose a new place or **Keep** the old one.
2. Select driving, motorcycle, cycling or walking. For buses and trains, see [Public transit](./public-transit.md).
3. Compare the highlighted paths, travel times and warnings. Choose **Start** and allow location access to [follow the route](#turn-by-turn-navigation).

If you see a dotted line between a place and the route, check how to cover that gap. OpenMapX shows gaps of 300 metres or more when the provider cannot reach the exact point. Travel time excludes the gap.

If [no route appears](../overview/troubleshooting.md#no-route-or-transit-journey-is-available), choose **Retry** or **Try with …** to use another provider when offered. Timed stops and [EV plans](#ev-route-and-charge-planning) restrict the choice of provider.

## Route options

Start with two points to compare alternatives. Adding a stop removes the alternatives. Where supported, avoid ferries and closures, or highways and tolls when driving. Choose an arrival time to see when to leave on the route card or in the [trip timeline](#stop-times-and-dwell).

Driving and motorcycle routes check scheduled restrictions at departure or at your selected arrival time, separately for each timed leg. A restriction may change during the drive. Check the route card or EV plan for closures the provider could not check or avoid.

When cycling, select a touring, road, mountain or gravel profile. Hill, surface and speed preferences depend on the provider. On a cycling or walking route, move over the elevation profile, if available, to locate a climb on the map.

### Reading traffic information

Open **About traffic** to check the source. A delay such as **(+12 min)** compares the same path with and without current traffic speeds. Green means speeds cover the route and the delay is below the display threshold. **Current traffic speeds not confirmed** means coverage may be incomplete.

On timed trips, current speeds apply only to the leg you start now. Closures and the [traffic layer](./map-layers.md#transportation) use separate information.

## Add and time stops {/* #stop-times-and-dwell */}

Choose **Add stop**, pick a place and drag it into position. You can have ten points including the start and destination. The EV planner picks its own stops.

Use the clock on a stop to set **Leave after**, **Be there by** or **Appointment at** in local time. Add a visit of up to 24 hours under **Time at this stop**. For a 14:00 appointment and a 30-minute visit, you leave at 14:30 even if you arrive at 13:45. This also works for an appointment at the start. Otherwise, visits at the start or destination don't count.

Check **Trip timeline** for waiting, visits and conflicting times. The route card shows travel time alone. With two or more intermediate stops, you can choose **Optimize stop order**. Clear any fixed times first. You can keep visit durations. The first and last stops stay fixed.

### Find stops before you start

Open **Stops along the route** below the route cards on a trip without an EV plan, timed stops or visits. Choose a category or use **Chain or category** to search by name. Try “coffee on my route” and select the suggested category. Leave out opening hours and detour limits.

Search covers the first 1,000 km, within about 1.2 km of the route or 500 m on foot. Categories vary by mode. Look for fuel and parking when driving, bike shops when cycling or drinking water on foot. Partial results may omit stops.

Select a result to compare the extra time and distance. Check road access, opening hours and the grade and age of any fuel price. **Add stop** inserts the place in route order and replans the trip.

## Save a trip

Sign in, fill in all stops and choose **Save trip**. Review the coordinates, enter a name and confirm. If OpenMapX cannot check a stop because the local place index is unavailable, leave the route open and try again later.

On any device, open **Saved → Trips** with the same account. OpenMapX plans the route again from the saved points, mode, times and preferences. Check the date and time before leaving. A route may use a verified entrance while keeping the original destination. Coordinates replace names OpenMapX cannot verify or reuse.

Use the pencil to rename a trip or the bin to delete it. Unreadable trips count towards the 500-trip limit even if an older server cannot show the total. Before deleting one, try updating OpenMapX and [download your account data](./accounts-and-privacy.md#request-a-copy-of-your-data). Check the trip number carefully. You cannot preview or restore an unreadable trip in the app.

## EV route and charge planning

Use one start and one destination. The map needs charging station data and a driving provider that supports your route options. If no plan appears, check the selected time and road restrictions.

When you switch to **EV**, OpenMapX asks before removing intermediate stops or changing **Arrive by** to **Depart now**. OpenMapX also warns you if you set a time on the start or destination. EV planning ignores those times until you switch back to **Driving**. A trip departure set with **Depart at** still applies. Choose **Cancel** to keep your trip.

1. Select **EV** when driving. Choose a [saved vehicle](./vehicles-and-parking.md), an Open EV Data model or a custom vehicle. Check battery size, consumption, charging limits and connectors.
2. Set **Current battery**, **Charge to** and **Arrival reserve**. Enter the **Outside temperature**. The default of 20 °C can overestimate winter range.
3. Review **Charge on arrival** and the drive and charge times. Select each station to check access, power, availability and tariffs. OpenMapX doesn't reserve a charger. Availability can change.
4. Choose **Start** if the plan reaches the destination with at most eight charging stops. Check your range as you drive. OpenMapX keeps the planned stops and cannot read your battery level.

### Check the plan before leaving

**No suitable charger.** If sources did not answer, retry. If data is missing, ask the operator about coverage. If you selected **Only route to these networks** under **Preferred networks**, choose **Route without the network restriction** to widen this search. Your preference applies again when you change the trip or vehicle.

**Access and hours.** The planner excludes private, permit-only and reserved parking and chargers known to close during the planned stop. Verify eligibility at **Customers only** sites. An adjusted route can change the arrival time. Check hours again at stops marked **May be closed while you charge**.

**Range.** A plan may ask you to charge past your target or warn that you'll arrive below your reserve. Review any straight-line estimates and allow extra charge for uncertain distances. If you cannot complete a leg, the plan cannot start.

**Cost.** Enter **Home electricity price** to include energy from home. When every price is known, the plan totals each currency separately. A changing rate appears as a range. Mixed currencies within one charge prevent estimates for that stop and the trip. Estimates exclude parking after charging. They also exclude congestion fees, which some operators charge at busy sites. When a stop has an estimated cost, the plan says if its tariff could add one. Select the station to see the fee and its conditions.

### Follow charging stops

The arrival time you see and [share](#share-your-arrival) includes charging. Remaining driving time excludes it. If a charge takes over 24 hours, navigation keeps the stop but excludes its duration from the arrival estimate.

Your position starts and ends the countdown at a charger. Changing the route ahead keeps the countdown. Leaving early or skipping the stop removes unused time. Poor GPS reception can affect timing.

## Turn-by-turn navigation

The banner and voice guide you from the start. On foot, the initial direction stays visible for the first few metres and repeats after rerouting. In other modes, you get it while stationary at the start. A nearby turn takes priority.

Check lane guidance and exit numbers against road signs. Prompts can mention traffic lights and landmarks. Looking up landmarks can send turn locations to an OpenStreetMap query service.

### Adjust the view and guidance {/* #3d-navigation */}

Pan to look ahead and recenter to follow your position. **Route overview** shows the route north-up. **3D view** brings the camera closer when driving or motorcycling and remembers your choice.

Use the navigation settings to change voice guidance, timing and screen wake behavior. Changes to **Avoid motorways**, **Avoid tolls** or **Avoid ferries** replan the remaining trip and apply to later reroutes.

Driving and cycling can show measured speed beside a known limit. Limits and alerts depend on coverage and connectivity. **Speed-camera alerts** are off by default. Even if enabled, they stay off where restricted and may be skipped near borders or when country data is uncertain.

### Search for a stop along your route

Choose **Search along route** to look up to 25 km ahead. A detour in minutes “by road” uses your remaining itinerary. A straight-line estimate cannot confirm access. Check the entrance and choose **Add** to replan from your location with the other stops in order.

Open **Stops** to see distances and arrival times, including planned visits, or remove a stop. The banner shows how to continue near a stop. English and German announcements include the side of the road when available. They require a provider that identifies each stop arrival, which BRouter does not.

### If the route changes

After a wrong turn, OpenMapX replans from your position and keeps outstanding stops. Driving routes follow your heading where possible. Repeated reroutes can pause briefly. With **Avoid closures and incidents** on, the app also looks for ways around new closures. It tells you about what applies to you at that moment. A night closure counts during its hours, and a lorry ban isn't announced in a car. Reports that nobody has confirmed are announced as unconfirmed and never change your route.

With current traffic speeds, the app checks driving routes about every five minutes and updates your arrival time. It can offer a much faster route while the map is on screen. Turn off offers in navigation settings.

On ferries, the map follows the ship even off the planned line and waits for land before checking faster routes or closures. Without a location fix, your position can advance along the route for up to two minutes. [Download coverage](./offline-maps.md) before losing connectivity. Replanning needs a connection.

End a drive within 1 km of the destination to [save your parking spot and continue on foot](./vehicles-and-parking.md#parking-near-your-destination).

### Share your arrival

Anyone with the link can see your account name, location, travel mode, destination and estimated arrival without signing in. For a route without live progress, [share the route instead](#sharing-a-route).

During road or transit guidance, sign in and choose **Share arrival → Create link** in the navigation menu. Your device sends its position about every 20 seconds, including with the screen locked in the phone app. The server keeps only the latest position in memory.

Open **Your arrival is being shared** to retrieve the link or **Stop sharing**. Sharing ends on arrival, ending or discarding the trip, signing out, switching accounts, sharing another trip, a server restart or after 24 hours. Resuming an interrupted trip can resume sharing too.

If the connection drops, the last position and its time can remain visible for an hour. This also applies if your device stops sharing but the server has not confirmed it. If stopping fails, try again.

On transit, the estimated arrival can disappear if a service is cancelled, skips your stop or you may have got off elsewhere. A rerouted final walk also hides the estimate. Your position stays visible.

## Sharing a route

Sign in and choose **Share → Create share link** for a ground or transit route. Check coordinates, appointment times, visits and accessibility settings first. Anyone with the link can read the stops, mode, times and preferences, plus permitted place IDs, names and entrances. Your trip name and notes stay private.

**Open in OpenMapX** replans the trip. Connections, path and travel time can change. Route links count towards your 100 stored links and have no automatic expiry. Rotate or delete one in **Account settings → Shared links** to revoke the old URL. If the operator restores the database, all route links stop working. Check the route before creating a new link.

## Save a route as a file

Open **Details → Export as GPX** on a driving, motorcycle, cycling or walking route. The file contains a track, stop waypoints, map credits and any available elevations. Load it on a GPS device, [open it in OpenMapX](./map-layers.md#your-own-files) or [save it on your phone](../overview/using-openmapx.md#save-files-from-the-phone-app).

## Flights and rides {/* #flights-a-deep-link-not-live-data */}

In flying mode, check the airports and choose a search engine. Opening the link sends supported trip details to the external site for schedules and prices.

In ride mode, review the pickup and destination details before transferring them. Fares may be estimates and quotes can expire. Comparison rights may limit results to one provider. Book in the external app or site.
