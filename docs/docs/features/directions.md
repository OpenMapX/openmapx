---
title: Directions & navigation
description: Traffic-aware road routing, EV charge planning, cycling and walking directions, turn-by-turn navigation, elevation, ride-hailing handoff, and flights deep-links.
sidebar_position: 3
---

# Directions & navigation

Plan driving, motorcycle, cycling, or walking routes, then follow them with
turn-by-turn navigation. [Public transit](./public-transit.md) has its own journey
planner. Ride and flying modes open external services for booking or search.

To plan a ground route:

1. Choose **Directions**, then set your origin and destination.
2. Select a travel mode. Add intermediate stops or change route options if needed.
3. Review the route, distance, duration, and any warnings. Select an alternative
   if the provider returns one.
4. Choose **Start** and allow device location for navigation.

The map sends routing requests to your instance's API, which calls the selected
routing provider. A provider can use a local engine or a configured hosted
endpoint. Some adapters have public hosted defaults, so a fresh instance does
not by itself keep route endpoints on the local server. Operators should review
[the routing engine configuration](../guides/routing-engines.md) and source terms.

## What you can do

- Add intermediate stops and optimize their order where no fixed stop times prevent it.
- Set leave-after, arrival, appointment, and dwell times for stops.
- Compare available alternatives and choose avoidance preferences.
- Inspect cycling or walking elevation when the engine supplies it.
- Plan EV charging stops using vehicle, charger, and tariff data.
- Navigate with spoken instructions, rerouting, and available lane/sign information.

Route duration, road suitability, traffic, charger availability, and accessibility
depend on source data and the selected engine. Review important restrictions
before travelling.

## How routing works

The routing integration tries compatible enabled engines in the order of its
**Provider order** setting (**Admin → Integrations → Routing → Configuration**,
or `INTEGRATION_ROUTING_PROVIDER_ORDER` with integration ids). The default is
BRouter, Valhalla, OSRM. An engine the list does not name, an installed one
included, follows the listed ones by its adapter priority. An error can advance
to the next compatible engine. Required capabilities, including time-aware
requests, can exclude an engine.

| Provider | Ground modes                          | Relevant limits                                                                                 |
| -------- | ------------------------------------- | ----------------------------------------------------------------------------------------------- |
| BRouter  | Cycling                               | Prepared segment coverage and bicycle profiles; no public fallback endpoint                     |
| Valhalla | Driving, motorcycle, cycling, walking | Prepared local data or configured hosted service; supports timed routing and elevation sampling |
| OSRM     | Driving                               | Coverage and profile depend on its prepared dataset; follows Valhalla in the default order      |

Every engine call first takes one unit from that engine's shared budget,
counted across all clients in Valkey: by default 3,000 calls a
minute and 500,000 a day per engine, set by the routing integration's
`providerRequestsPerMinute` and `providerRequestsPerDay`. Calls to the public
OSRM demo are held to its usage policy instead, 60 a minute and 10,000 a day;
see [Engine request budgets](../guides/routing-engines.md#engine-request-budgets).
A call past the budget is not sent; the next compatible engine is tried. If none can take it
the request answers 429 with `Retry-After`, unless an engine already failed
upstream, in which case that failure (502) is reported. While Valkey is
configured but unreachable, each API process counts the same budget itself, so
routing keeps working and stays metered.

Untimed cycling tries BRouter before Valhalla. Driving tries Valhalla before
OSRM. Running a compatible service does not establish that it has data for the
whole requested trip. Follow the [routing engine guide](../guides/routing-engines.md)
for setup and public endpoint limits.

When an engine fails or finds no route, the card offers the other available
engines that can plan the same trip (**Try with …**) beside **Retry**, and the
travel modes the available engines declare. EV and stop-window trips are not
offered another engine. If a chosen engine is no longer available, the trip goes
back to the provider order and a notice says so.

### Travel modes

Choose driving, motorcycle, cycling, or walking for ground routing. Transit
uses the transit planner. Flying is a [link to an external search](#flights-a-deep-link-not-live-data).

Highway and toll avoidance apply to driving. Ferries and closures can also be
avoided for walking and cycling, subject to provider support.

### Cycling preferences

Cycling offers touring, road, mountain-bike, and gravel profiles, with preferences
for quieter roads, smoother surfaces, and avoiding hills. An explicit cycling
speed can affect route estimates where the provider supports it.

BRouter is tried first for untimed cycling, followed by Valhalla. BRouter has no
common smooth-surface or cruising-speed control, and some profile-specific
combinations are unsupported. In those cases its attempt fails so another
compatible provider can answer. A route estimate depends on the selected engine
and data; a bicycle profile does not certify that every segment is safe or
suitable for your equipment.

### Departure and arrival times

Use the leave-now / depart-at / arrive-by picker for driving and motorcycle
trips. Transit exposes its own time picker. Timed cycling and walking are also
available through the routing API.

Timed requests require a time-aware provider, currently Valhalla among the built-in
ground adapters. Incompatible engines are excluded instead of silently returning
an untimed route. Time-conditional access and predicted speeds still depend on
the engine's data. Untimed travel estimates do not gain time-of-day information
from stop-schedule arithmetic alone.

Supported road-condition schedules are evaluated at the selected travel time,
including recurring windows in the source's local time zone. A closure not yet
in effect need not cause the same detour as an active closure.

### Reading traffic information

Driving and motorcycle cards can show an estimated extra duration, such as
**(+12 min)**, beside a colored travel time. It compares the same path with and
without the engine's current traffic speeds. The caption appears when the
comparison is at least five minutes and 10% of the comparison duration.

Open **About traffic** for the estimate's source, road-update status, and limits.
The dialog names the routing integration that planned the route, or **Hosted …
(Stadia Maps)** for the hosted Valhalla service.
Missing, incomplete or unusable coverage leaves the normal duration color;
**Current traffic speeds not confirmed** appears in the details and
screen-reader description. Live speeds may have been applied to some roads of
the route, or to none. A route can still show that available road updates were used: that verification
covers road changes such as closures, not live speeds on every road. A positive
delay estimate does not establish complete fresh congestion coverage for every
road.

A green duration means fresh, complete evidence confirms that current congestion
data was used for every road of the route and the delay is below the display
threshold. A self-hosted Valhalla engine provides that evidence for depart-now
car and motorcycle routes: it walks each route's own path against the same live
traffic write the route came from and finds a current speed on every road. The
evidence lasts at most two minutes. A route with any road lacking live speed
data, a hosted engine, another provider, or a planned departure keeps the normal
color, so a small or zero comparison alone does not produce green.

Road-update verification is separate from estimated delay. It applies only while
matching engine and server evidence remains current. Map overlay colors also do
not establish that traffic was used in the route's duration. See the
[traffic layer details](./map-layers.md#transportation).

## Stop times and dwell

Any stop on a trip can carry a time of its own. The clock button on a waypoint
row opens four choices:

- **Leave after**: do not depart this stop before the given time. Arriving
  early simply means waiting.
- **Be there by**: a deadline for arriving.
- **Appointment at**: both at once. You arrive by that time, and you leave at
  the appointment plus however long you stay, so getting there twenty minutes
  early does not move your departure.
- **Time at this stop**: how long you stay, from zero minutes up to a day. It
  combines with any of the three above.

Dwell is never folded into the driving time. The route card keeps showing travel
time; a timeline underneath shows arrival, stay, wait and departure at every
stop, together with the whole-trip span and how much of it is spent standing
still.

Every time is local to the stop it belongs to. On a trip that crosses a
time-zone boundary or a daylight-saving change, each stop is shown on its own
clock, with the offset labelled wherever it differs from yours. A departure
written during the hour skipped by a spring-forward change resolves to the first valid instant after it.

If a schedule is impossible, OpenMapX identifies the missed deadline and shows
the best schedule it could calculate. Contradictions such as leaving one stop after a later deadline are reported
before any route is requested.

Stop order cannot be optimised while a stop has a set time, because reordering
could move you past an appointment. Clear the times, optimise, then set them
again. Stops that only carry a dwell still optimise normally: the total time
spent at stops is the same in any order.

## Route options

The directions panel exposes the tuning knobs that map onto the routing API:

- **Avoid**: highways and tolls (driving only), and ferries and closures (any ground mode).
- **Units**: kilometers or miles, a per-user setting that also controls how
  distances and elevation read throughout the app.
- **Alternatives**: returned automatically for a straight two-point trip (no
  intermediate stops). Each alternative is a selectable card; the chosen one is
  highlighted on the map.
- **Traffic-aware alternatives**: driving and motorcycle alternatives use the
  engine's live-traffic request when one is available. The result is graph- and
  request-dependent: the engine may return only the primary route when no
  distinct alternative satisfies its cost and safety filters. Baseline durations
  supply the same-path estimated traffic-delay comparison shown on route cards;
  they can legitimately be slower than the live route.
- **Stops and optimization**: add intermediate waypoints, and ask the engine to
  reorder them into the shortest trip while keeping the first and last fixed.

:::note[Transit has its own options]
The "prefer modes," "fewer transfers / less walking," wheelchair-accessible, and
Deutschlandticket-only controls belong to transit journey planning, not
ground routing. See [Public transit](./public-transit.md).
:::

### Sharing a route

Signed-in users can turn the current ground route (driving, walking, cycling,
motorcycle) into a revocable **share link**: the Share button offers "Create
share link" next to the classic copy-the-URL option.

The link preserves route inputs and calculates a new route when opened; it does
not preserve the exact geometry or a guaranteed travel time. It supports 2 to 10
waypoints, labels up to 200 characters, mode, highway/toll/ferry preferences,
and the shared cycling preferences. The current share dialog does not include
stop appointments or dwell times. Review the opened route before relying on it.

The dialog creates a non-expiring snapshot link. It counts against the account's
100 stored share links. Rotate or delete it under **Account settings → Shared
links** to revoke the old URL. Anyone with the URL can view the shared inputs.

### Find stops before you start

Driving and motorcycle directions offer **Stops along the route** below the
route cards, so you can plan a fuel, charging, parking, food, shopping or hotel
stop, or a specific chain, while still comparing routes. The route cards,
alternatives and **Start** stay where they are. EV charge plans, trips with stop
appointments or dwell times, and walking, cycling and transit directions do not
show it.

The search covers the selected route from its start, in 25 km windows, keeping
two requests in flight at a time. Results appear in route order with their
distance from the start, as a list and as pins on the map. Routes longer than
1,000 km are searched for their first 1,000 km, and the panel says so. Like the
navigation search, it keeps places within 1,200 m of the route. The panel says
when part of the route could not be searched (with **Retry**), or when a busy
area returned only a selection of its places. Fuel and charging stations come
from map data. A station mapped without a name is listed under its brand or
operator, here and in other category results.

When the server offers fuel prices, each fuel station shows the price of one
grade and how long ago it was reported, as the fuel layer's map labels do. The
grade is the first fuel type selected in the fuel layer's filter while that
layer is shown, otherwise diesel. A station is matched to the price data when
the two lie within 100 m of each other and their brands do not differ; each
price goes to the closest station only, so a station across the road never
shows its neighbour's price. A station without a match, or without a price
for that grade, says **Price unknown**, but only once some station along the
route has a price; where the price data has none, stations show no price line.
Stations are listed at once and their prices fill in as they arrive, looked up
in small areas two at a time; a failed lookup marks its stations' prices
unknown under the same rule. Prices are looked up again when the
search is opened after a few minutes, not while it stays on screen. The price
source is credited with the list.

The straight-line estimate shown for each result does not prove road access.
Selecting a result plans the trip through that stop by road, with the same
routing provider and options as the displayed route. The card shows the extra
time and distance compared with the route you selected, which may be an
alternative, or that the stop is unreachable. Only the selected result is
compared.

**Add stop** inserts it as an ordinary waypoint, before the next of your stops
beyond its position on the route, so your stops keep their order. The routes are
then recalculated as for any waypoint change; with an intermediate stop the
engine returns no alternatives. The search stays available for the next stop.
A route takes at most ten waypoints in total,
and the panel says when that limit is reached. The search does not check
opening hours, and shows prices only for fuel.

## Elevation

Cycling and walking routes can include elevation samples along the path. The app turns those samples into an elevation profile: a chart of
the terrain plus total ascent, total descent, maximum elevation, and average grade. Hovering the chart highlights the matching
point on the map, and the profile auto-expands for non-driving routes where the
climb is significant. BRouter can return route elevation from its segment data; Valhalla provides
elevation sampling. OSRM does not provide elevation. The profile follows your metric/imperial unit setting.

## EV route and charge planning

EV is a driving submode. Choose a vehicle from the bundled Open EV Data catalog
(searchable by make) or enter a custom battery size, consumption, AC/DC charge
limits, taper point, and connector set. Then set starting charge, target charge
at stops, minimum arrival reserve, preferred or excluded charging networks, and
an optional home-energy price and currency.

The planner first computes the road route, searches charging sites along its
corridor, evaluates detours with a route matrix, and reroutes through the
selected stops. At each site it picks the charge point the vehicle would use: a
connector it plugs into, on a charge point that is in service (one a live status
reports out of order, or one still planned, is skipped), at the highest power,
and at equal power one that is free right now. It accounts for elevation and
temperature, the vehicle's charge curve and AC/DC limits, network preferences,
and live availability when the stop is reached soon after you plan; a status
past its validity never counts as free.

Price estimates use available tariffs for the selected connector, the station's
local time, session length, and energy amount. Applicable time windows, tiers,
VAT, and tariff minimum/maximum prices can affect the result. Ad hoc tariffs
are preferred when available. Parking time after charging is not included in the
planned stop. The result separates driving and charging time and shows estimated
energy, arrival charge, and cost only where the data supports them.

Check warnings for missing or partial charger sources, tight charge reserves,
and a lack of compatible stops. Selecting a charging stop opens its place card.
Availability can change before arrival; the estimate does not reserve a charger
or guarantee the price you will pay.

EV planning currently supports one origin and one destination; arbitrary user
waypoints are not accepted because the planner owns the charging stops. It
requires Valhalla routing plus an installed charging-site provider (such as the
[OpenConditions extension](../administration/community-extensions.md#example-openconditions));
without one the plan says no charger data is available instead of failing. Live
occupancy and tariffs depend on the feeds available in the trip region.

## Turn-by-turn navigation

Once you have a driving, cycling, or walking route, you can start turn-by-turn
navigation directly in the browser. Navigation uses your
device's location to follow your progress along the route and shows, in real
time:

- a **maneuver banner** with the next turn, its distance, and a direction icon;
- **interchange signage** on motorway exits: an exit-number badge, route shields
  in the sign colours of the country each exit is in (so a trip into Switzerland
  switches to green motorway signs at the border), and the toward destinations in the banner and directions list, using the engine's sign
  data;
- **lane guidance** at junctions that have it, dimming the lanes you should not
  take and brightening the one to follow. Where every lane points straight on
  before a split, OpenStreetMap's per-lane destinations pick the lanes toward
  the signed destination; when nothing tells the lanes apart, none is
  highlighted. Engine-reported lane rejection is never overridden by a guessed
  turn direction;
- a **speed-limit badge** when the road's limit is known;
- an **arrival card** with the remaining distance and estimated time of arrival.

On the approach to any maneuver, the camera **tilts and closes in** so the turn
reads as a place, and an **arrow on the map** traces the route through the split.
Both revert automatically after the maneuver, and a pinch or drag during the
approach is never interrupted. Small speed changes keep the same maneuver in
focus; the emphasis resets when the maneuver passes, the route changes, or you
move back far enough to leave its approach.

Navigation also speaks instructions aloud (voice guidance can be toggled off) and
offers a **keep-screen-on** option that holds a wake lock so the display does not
sleep while you drive. If you leave the route, OpenMapX **reroutes
automatically** from your current position; when a reroute can't be computed it
shows a notice and tries again a little later. After any three successful
reroutes within two minutes, rerouting pauses for 30 seconds. In a tunnel or another gap in location, your position keeps moving
along the route for up to two minutes while the map is on screen, slowing to a
stop, until the next real location arrives. The browser and the installed app
follow the same rules, and **Early** and **Late** voice timing move every
announcement to one and a half times or six tenths of its usual distance in
both. A recenter control snaps the
camera back to follow mode after you pan away to look ahead. In the installed
app, the screen wake lock is released when you arrive, and location tracking
stops a few seconds later, once the arrival announcement has played.

A navigation menu keeps route overview, satellite view, contextual overlays,
directions, settings, and search-along-route within reach. Voice selection,
north-up/follow behavior, avoidance preferences, and screen wake-lock controls
are adjustable without abandoning the route; in the installed app, voice
guidance, voice timing and keep-screen-on changes reach the running trip at
once. For a driving or motorcycle trip,
road conditions and self-hosted traffic flow switch on contextually; a manual
layer choice is respected and restored when the trip ends. Incidents ahead can
produce approach alerts, including confirmation/negation prompts when the
[OpenConditions extension](https://github.com/OpenConditions/openconditions)
(crowd reporting) is installed.

Approach alerts also cover stop signs, railway level crossings, speed bumps and,
when enabled where they are legal, speed cameras from OpenStreetMap. An alert is
shown only when the route drives along the road that carries it, in a direction
it applies to: a stop sign on a side street, or a speed bump on a parallel street
or on a road passing under a bridge, is not announced. Stop signs follow their
mapped `direction` or `stop:direction`. A stop sign mapped on the junction itself
applies to the junction's minor roads unless it is tagged `stop=all`. An
undirected one applies toward the nearest junction. Speed bumps are height
changes (humps, tables, cushions, rumble strips); chicanes and narrowings are not
announced. Give-way signs follow the same direction rules as stop signs, and
marked pedestrian crossings without signals are shown too; both appear on
screen only, without a sound or vibration, because they are frequent in town.
These alerts need a connection.

Navigation requires usable location fixes. Browser wake locks, speech, background
behavior, and connectivity depend on the device. Prepare
[offline coverage](./offline-maps.md) before losing connectivity; offline
continuation cannot calculate an arbitrary new route.

### 3D navigation

For driving and motorcycle trips, the **3D view** row in the navigation menu
switches to a 3D navigation view. It is off by default and remembered for your
next trips. In 3D:

- the camera sits lower and closer, tilts further and looks a few seconds ahead
  along the route. Before a turn at a junction it keeps to the street and turns
  with you as you cross the junction;
- buildings rise from zoom 16.5, as outside navigation, and landmarks, street paint, traffic signals
  and stop and give-way signs stand in the scene. The route passes behind
  buildings that stand in front of it and shows faintly through them;
- the route is drawn at the real width of a lane;
- close to a turn, the arrow stands raised above the road;
- where lane guidance is shown and the street detail tiles are available, the
  recommended lanes are highlighted on the road itself. The highlight appears
  only where OpenStreetMap's lane tags on the road you are on agree with the
  routing engine's lane guidance; elsewhere the road stays plain. Along the
  highlight, the arrow and your position marker are drawn in the highlighted
  lane. Your location cannot tell lanes apart, so this shows where to be, not
  which lane you are in; routing and progress still follow the route line.

The car screen (Android Auto) stays flat.

### Voice prompts that name what you see

Close to a turn, a driving or motorcycle prompt can name something you can see
instead of a distance: "At the second traffic light, turn right" or "At the Aral
petrol station, turn left". Traffic lights are counted only up to the third,
from the traffic signals the route is map-matched against, and only where the
whole stretch to the turn was matched. Landmarks are petrol stations,
supermarkets and fast-food restaurants by their brand, pharmacies, and churches,
mosques and synagogues, within 30 m of the turn on the side you turn to and with
no other of their kind within 150 m. Names are never read out. When neither
applies, the prompt keeps its distance. Landmarks come from OpenStreetMap
through the Overpass API, queried by the OpenMapX server for the turn points
without any user identifier.

### Search for a stop along your route

Choose a category (fuel, charging, restaurants, cafés, supermarkets, parking or
hotels) or a chain from **Search along route** while navigating. Discovery
looks up to 25 km ahead within a 1,200 m geometric corridor. That cheap discovery
step does not prove road access: a nearby service area may be across a motorway
or river.

For a shortlist of six stops, OpenMapX compares the complete remaining itinerary
with and without each stop. **By road** labels show the extra routing time; the
card also shows extra distance. Both itineraries use the active mode, avoidance
preferences and routing provider. Existing user stops keep their order, and the
new stop is inserted before the next stop beyond its position on the route.

A selected fuel station's card shows its price and age, or **Price unknown**,
by the same rules as **Stops along the route** before you start.

A known routing entrance is preferred when the place source supplies one.
Otherwise the card explicitly says it routes to place coordinates and the
entrance is unknown. A network estimate does not verify that a coordinate is an
entrance or that a business is open.

- **Straight-line estimate / ~**: only geometric distance and speed are available.
- **Checking**: the road comparison is pending.
- **Unavailable / unknown**: the provider failed, returned unusable data, or could
  not honor the pinned routing request.
- **No route / unreachable**: the provider returned no route through that stop.
  Adding it is disabled.

Estimates expire after 60 seconds and are removed when the route, provider,
preferences, or search changes. Small movements can reuse a rounded route
position, so an estimate is not recalculated for every location fix.

**Add** replans from the current position using the same insertion rules. **Cancel**
can dismiss a pending selection; a late response cannot change a newer route or
navigation session. This uses the existing routing configuration and adds no
admin setting.

## Flights: a deep-link, not live data

Selecting the **flying** mode does not route an air leg or fetch live flight
data. OpenMapX has no flight feed; instead, the flights integration is a set of
**deep-link builders**. It uses origin and destination airports,
dates, passengers, cabin class, and a direct-only preference to construct a
pre-filled search URL for an external flight engine, then opens it in a new tab.

- The panel resolves the **nearest airport** to your directions origin and
  destination automatically, and lets you change either one. (Airport lookup is
  powered by a separate open-data integration, not the flights integration
  itself.)
- You pick which **search engine** to open: Skyscanner, Google Flights, KAYAK,
  Kiwi.com, momondo, or Skiplagged, with one preselected by configuration. The
  UI dims any input a given engine can't carry into its URL, so you know what
  will and won't transfer.
- OpenMapX's API receives the selected inputs to construct the redirect. The
  external flight engine receives the fields it supports when your browser
  follows that redirect. It has its own privacy terms. OpenMapX does not fetch
  live flight schedules or prices.

## Rides

Choose ride mode to see the driving route and configured ride services for the
trip. Availability, supported handoff fields, and estimates vary by provider.

OpenMapX never books the ride. Choosing a provider opens their app or website, and
the fare, the vehicle and the booking are entirely theirs.

There are two kinds of provider:

- **Apps you hand off to** (Uber, Lyft, Bolt, FREENOW, Yango). No credentials, no
  data fetched: the link is built on your server when you click it. Some of these
  can carry your pickup and destination into the app and some publish no way to do
  so. The panel explains which trip fields will transfer.
- **Open on-demand feeds** in [GOFS](https://gofs.org/) format: taxi registries,
  microtransit and paratransit operators that publish their service areas, hours,
  wait times and fares openly. These can provide published coverage, wait times, and tariff-based estimates;
  they are not necessarily binding quotes.

Check these limits before opening a provider:

- **One provider at a time, by default.** Several ride-hailing providers' API terms
  forbid presenting them in a list beside competitors. An operator can enable
  comparison, and when they do, only providers whose terms permit it join the list.
- **"Estimated" means estimated.** A price with that label was computed from an
  operator's published tariff, not quoted by the service for your trip. A price
  without it came from the provider.
- **Quotes go stale.** They expire in about a minute. The panel counts down and
  fetches a fresh price the moment one lapses, but only while you are actually
  looking at it. Switching tabs or leaving it inactive for a few minutes stops
  automatic refresh. A Refresh link brings it back.
- For open feeds, OpenMapX processes pickup and destination on the server to
  determine coverage and estimates. App handoffs send their supported trip fields
  to the external service when you open the link. Review the selected provider's
  privacy information.

## Configuration

Operators configure engine services, prepared data, endpoints, and credentials
through the [routing engine guide](../guides/routing-engines.md) and
[Admin → Integrations](../administration/integrations-administration.md).

Valhalla can fall back to a hosted Stadia Maps endpoint and OSRM to its public
demo when no local service or explicit endpoint resolves. Those services have
their own credentials, terms, and limits. BRouter requires a local service or an
explicit endpoint. Review the effective endpoint rather than assuming an empty
setting means local-only routing.

Flight search and ride handoffs have separate integration settings. They do not
install a local flight or ride-booking service.

## Related features

- **[Search](./search.md)**: find the places you route between.
- **[Public transit](./public-transit.md)**: journey planning by bus, train,
  and tram.
- **[Map layers](./map-layers.md)**: traffic, satellite, and other overlays you
  can switch on while planning a route.
- **[OpenConditions](https://github.com/OpenConditions/openconditions)**:
  installable extension for road conditions, mobility feeds, and crowd reports.
