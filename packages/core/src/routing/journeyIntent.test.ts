import { afterEach, expect, it } from "vitest";
import { useDirectionsStore } from "../stores/directionsStore";
import {
  decodeJourneyIntent,
  encodeJourneyIntent,
  journeyDraft,
  journeyIntentSchema,
  journeyScheduleSchema,
  journeyWithoutStop,
  journeyWithStop,
  readJourneyParams,
  waypointPlace,
  writeJourneyParams,
} from "./journeyIntent";

const destination = waypointPlace({
  id: "osm:node/9",
  ids: { saved: "private", wikidata: "Q42" },
  routingEntrance: [11, 51],
});
function plan() {
  const s = useDirectionsStore.getState();
  s.setWaypoint(0, [10, 50], "Start");
  s.setWaypoint(1, [11, 51], "Museum", destination);
  s.setWaypointSchedule(1, {
    fixedAt: "2026-12-19T12:30",
    dwellSeconds: 1800,
    timeZone: "Europe/Berlin",
  });
  return s;
}
afterEach(() => useDirectionsStore.getState().close());
it.each(["transit", "cycling", "motorcycle", "walking", "driving"] as const)(
  "round trips %s inputs without results or private ids",
  (mode) => {
    const s = plan();
    s.setMode(mode);
    const time = new Date(2026, 11, 19, 9, 0);
    s.setTransitTimeMode("arrive");
    s.setTransitArrivalTime(time);
    s.toggleTransitPreferredMode("train");
    s.setTimeMode("depart");
    s.setTripTime(time);
    s.setActiveRouteIndex(2);
    const state = useDirectionsStore.getState();
    const intent = encodeJourneyIntent(journeyDraft(state));
    const decoded = journeyIntentSchema.parse(JSON.parse(JSON.stringify(intent)));
    expect(decoded).toEqual(intent);
    expect(decoded).toMatchObject({
      version: 2,
      mode,
      tripTime: mode === "transit" ? time.toISOString() : "2026-12-19T09:00",
      timeMode: mode === "transit" ? "arrive" : "depart",
    });
    if (decoded.mode === "transit")
      expect(decoded.transit?.transitPreferredModes).toEqual(["train"]);
    expect(JSON.stringify(intent)).not.toMatch(/activeRouteIndex|private|transitItineraries/);
    expect(decodeJourneyIntent(decoded).waypoints.at(-1)).toEqual({
      coords: [11, 51],
      label: "Museum",
      place: destination,
      schedule: state.waypoints.at(-1)?.schedule,
    });
    s.openJourney(decodeJourneyIntent(decoded));
    expect(encodeJourneyIntent(journeyDraft(useDirectionsStore.getState()))).toEqual(intent);
  },
);
it("only an explicit stop change replaces the last place", () => {
  const s = plan();
  s.insertWaypoint(1, [10.5, 50.5], "Cafe");
  s.setMode("transit");
  s.setTransitItineraries([]);
  s.setMode("cycling");
  s.setEvMode(true);
  expect(encodeJourneyIntent(journeyDraft(useDirectionsStore.getState()))).toMatchObject({
    isEvMode: true,
  });
  s.setEvMode(false);
  s.setRoutingProvider("router");
  expect(useDirectionsStore.getState().waypoints.at(-1)?.place).toEqual(destination);
  s.setWaypoint(1, [10, 50], "Pin");
  expect(useDirectionsStore.getState().waypoints.at(-1)?.place).toBeUndefined();
});
it("rejects broken references, partial trips and unsupported versions", () => {
  expect(encodeJourneyIntent(journeyDraft(useDirectionsStore.getState()))).toBeNull();
  plan();
  const intent = encodeJourneyIntent(journeyDraft(useDirectionsStore.getState()));
  expect(journeyIntentSchema.safeParse({ ...intent, version: 1 }).success).toBe(false);
  for (const place of [
    { placeId: "saved:private" },
    { placeId: "osm:node/9", ids: { osm: "node/7" } },
    { placeId: null, routingEntrance: [90, 100] },
  ]) {
    expect(
      journeyIntentSchema.safeParse({
        mode: "transit",
        version: 2,
        waypoints: [
          { lng: 0, lat: 0 },
          { lng: 1, lat: 1, place },
        ],
      }).success,
    ).toBe(false);
  }
});

it("retains a valid entrance when an alias set is too large", () => {
  const ids = {
    osm: "node/9",
    wikidata: "Q42",
    eva: "7",
    gtfs: "a",
    nsr: "a",
    entur: "a",
    coops: "a",
    pegel: "a",
    ioc: "a",
    "ca-iwls": "a",
    kartverket: "a",
    oa: "a",
    "openseamap-harbour": "7",
    instagram: "a",
    facebook: "abcd",
    yelp: "aaa",
    "google-maps": "12345",
  };
  expect(waypointPlace({ id: "osm:node/9", ids, routingEntrance: [10, 50] })).toEqual({
    placeId: "osm:node/9",
    routingEntrance: [10, 50],
  });
});

it("requires v2 for every route and rejects mixed time formats", () => {
  const waypoints = [
    { lng: 1, lat: 2 },
    { lng: 3, lat: 4 },
  ];
  const legacy = { mode: "driving", waypoints };
  for (const route of [
    legacy,
    { ...legacy, mode: "transit" },
    { ...legacy, waypoints: [waypoints[0], { ...waypoints[1], place: destination }] },
    { ...legacy, version: 2, timeMode: "depart", tripTime: "2026-12-19T09:00:00Z" },
    { ...legacy, version: 2, mode: "transit", timeMode: "depart", tripTime: "2026-12-19T09:00" },
  ])
    expect(journeyIntentSchema.safeParse(route).success).toBe(false);
});

it("keeps link labels transient without accepting a redirect to an unverified entrance", () => {
  const params = new URLSearchParams();
  writeJourneyParams(params, {
    waypoints: [
      {
        coords: [6, 50],
        label: "Preview",
        place: { placeId: "osm:node/9", routingEntrance: [6.0001, 50] },
      },
      { coords: [7, 51] },
    ],
  });
  expect(readJourneyParams(params)?.waypoints[0]).toEqual({
    coords: [6, 50],
    label: "Preview",
    place: { placeId: "osm:node/9" },
  });
});

it("reopens a coordinate-only stop with a readable fallback and leaves the selected point intact", () => {
  useDirectionsStore.getState().openJourney(
    decodeJourneyIntent({
      version: 2,
      mode: "driving",
      waypoints: [
        { lat: 50, lng: 6 },
        { lat: 51, lng: 7, place: { placeId: "osm:node/9", routingEntrance: [7.0001, 51] } },
      ],
    }),
  );
  const state = useDirectionsStore.getState();
  expect(state.waypoints.at(-1)).toMatchObject({ coords: [7, 51], label: "51.000000,7.000000" });
  expect(encodeJourneyIntent(journeyDraft(state))?.waypoints.at(-1)).toMatchObject({
    lat: 51,
    lng: 7,
    place: { routingEntrance: [7.0001, 51] },
  });
});

it("adds a stop ahead of the ones still to come and after the ones passed", () => {
  const at = (lng: number) => ({ lng, lat: 50 });
  const appointment = { dwellSeconds: 120 };
  const journey = {
    version: 2 as const,
    mode: "driving" as const,
    waypoints: [at(1), at(2), at(3), at(4)],
    schedules: [null, null, appointment, null],
  };
  // The stop at 2 is behind; the route leads from the current position to 3 and 4.
  const route: [number, number][] = [
    [2.5, 50],
    [2.8, 50],
    [3, 50],
    [4, 50],
  ];
  const next = journeyWithStop(journey, route, { index: 1, waypoint: at(2.8) });
  expect(next.waypoints.map((stop) => stop.lng)).toEqual([1, 2, 2.8, 3, 4]);
  expect(next.schedules).toEqual([null, null, null, appointment, null]);
  expect(journey.waypoints).toHaveLength(4);
});

it("leaves out a stop together with its appointment", () => {
  const at = (lng: number) => ({ lng, lat: 50 });
  const appointment = { dwellSeconds: 120 };
  const journey = {
    version: 2 as const,
    mode: "driving" as const,
    waypoints: [at(1), at(2), at(3)],
    schedules: [null, appointment, null],
  };
  const next = journeyWithoutStop(journey, 1);
  expect(next.waypoints.map((stop) => stop.lng)).toEqual([1, 3]);
  expect(next.schedules).toEqual([null, null]);
  expect(journey.waypoints).toHaveLength(3);
});

it("caches valid timezone checks in journeyScheduleSchema without caching invalid zones", () => {
  const Original = Intl.DateTimeFormat;
  let constructed = 0;
  Intl.DateTimeFormat = new Proxy(Original, {
    construct(target, args, newTarget) {
      constructed += 1;
      return Reflect.construct(target, args, newTarget);
    },
  });
  try {
    expect(journeyScheduleSchema.safeParse({ timeZone: "Europe/Berlin" }).success).toBe(true);
    expect(journeyScheduleSchema.safeParse({ timeZone: "Europe/Berlin" }).success).toBe(true);
    expect(constructed).toBe(1);

    expect(journeyScheduleSchema.safeParse({ timeZone: "Not/AZone" }).success).toBe(false);
    expect(journeyScheduleSchema.safeParse({ timeZone: "Not/AZone" }).success).toBe(false);
    expect(constructed).toBe(3);
  } finally {
    Intl.DateTimeFormat = Original;
  }
});
