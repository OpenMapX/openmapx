import "../../test/integration-http";
import { createNoopLogger } from "@openmapx/integration-framework/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createEnturClient,
  createEnturGeocoderSources,
} from "../../../../../packages/entur-client/src/index";
import { createHttpClient } from "../../integration-clients";
import { streamedJsonResponse } from "../../test/streamed-response.js";

// Literal Google polyline fixture at precision 5; fixed coordinate oracles below.
const ENCODED_SHAPE = "wculJ_in`A~Wg{Cnd@giB";

let mockFetch: ReturnType<typeof vi.fn>;

beforeEach(() => {
  mockFetch = vi.fn();
  vi.stubGlobal("fetch", mockFetch);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mockOk(data: unknown) {
  return streamedJsonResponse(data, { headers: { "Content-Type": "application/json" } });
}

function nsrPolygon(...coordinates: number[]) {
  return {
    exterior: {
      abstractRing: {
        type: "LinearRing",
        value: {
          posList: {
            value: coordinates,
          },
        },
      },
    },
    id: "test-polygon",
  };
}

async function loadModule() {
  const mod = await import("@integrations/transit-entur/provider.js");
  const client = createEnturClient({
    http: createHttpClient(createNoopLogger()),
    upstreamRuntime: {
      admitSharedRequest: async () => ({ allowed: true }),
      deferSharedRequests: async () => {},
    } as never,
    config: { clientName: "openmapx-tests" },
    sourceIds: {
      journeyPlanner: "planner",
      vehicles: "vehicles",
      nsr: "nsr",
      geocoder: "geocoder",
    },
    contributors: { "entur-geocoder-nsr": [] },
    isSourceAllowed: async () => true,
  });
  return mod.createEnturTransitProvider(client, new AbortController().signal, {
    geocoderSources: createEnturGeocoderSources({
      contributors: client.contributors,
      isSourceAllowed: async () => true,
    }),
    boundaryCountry: "no",
    multiModal: "parent",
  });
}

describe("Entur transit stop discovery", () => {
  it("maps nearby stop places to Entur transit stops with NSR identities", async () => {
    mockFetch.mockResolvedValueOnce(
      mockOk({
        data: {
          nearest: {
            edges: [
              {
                node: {
                  place: {
                    __typename: "StopPlace",
                    id: "NSR:StopPlace:288",
                    name: "Nationaltheatret stasjon",
                    latitude: 59.91539,
                    longitude: 10.728133,
                    transportMode: ["rail", "metro"],
                    transportSubmode: ["unknown"],
                  },
                },
              },
            ],
          },
        },
      }),
    );

    const { getStopsNearby } = await loadModule();
    const stops = await getStopsNearby(59.915, 10.728, 500);

    expect(stops).toEqual([
      {
        id: "entur:NSR:StopPlace:288",
        primaryScheme: "nsr",
        ids: {
          entur: "NSR:StopPlace:288",
          nsr: "StopPlace:288",
        },
        codes: [{ namespace: "nsr", value: "NSR:StopPlace:288" }],
        name: "Nationaltheatret stasjon",
        lat: 59.91539,
        lng: 10.728133,
        modes: ["rail", "subway"],
        provider: "entur",
      },
    ]);

    const [url, init] = mockFetch.mock.calls[0] ?? [];
    expect(url).toBe("https://api.entur.io/journey-planner/v3/graphql");
    expect(new Headers(init.headers).get("ET-Client-Name")).toBe("openmapx-tests");
  });

  it("uses the Entur geocoder for stop-name search and keeps NSR ids", async () => {
    mockFetch.mockResolvedValueOnce(
      mockOk({
        type: "FeatureCollection",
        metadata: {
          query: { limit: 5, lang: "en" },
          resultCount: 1,
          timestamp: "2026-10-19T10:00:00Z",
        },
        features: [
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [10.753051, 59.910357] },
            properties: {
              id: "NSR:StopPlace:59872",
              source: "nsr",
              layer: "stopPlace",
              names: { default: "Oslo S", display: "Oslo S, Oslo" },
              stopPlaceTypes: ["railStation", "onstreetBus"],
              transportModes: [{ mode: "rail" }, { mode: "bus" }],
            },
          },
        ],
      }),
    );

    const { searchByName } = await loadModule();
    const stops = await searchByName("Oslo S", 5);

    expect(stops).toEqual([
      {
        id: "entur:NSR:StopPlace:59872",
        primaryScheme: "nsr",
        ids: {
          entur: "NSR:StopPlace:59872",
          nsr: "StopPlace:59872",
        },
        codes: [{ namespace: "nsr", value: "NSR:StopPlace:59872" }],
        name: "Oslo S",
        lat: 59.910357,
        lng: 10.753051,
        modes: ["rail", "bus"],
        provider: "entur",
        contributors: [],
      },
    ]);

    const [url] = mockFetch.mock.calls[0] ?? [];
    const parsed = new URL(url);
    expect(parsed.pathname).toBe("/geocoder/v3/autocomplete");
    expect(parsed.searchParams.get("countries")).toBe("no");
    expect(parsed.searchParams.get("multimodal")).toBe("parent");
  });
});

describe("Entur boards and trip planning", () => {
  it("maps estimated calls to departures with encoded service-journey ids", async () => {
    mockFetch.mockResolvedValueOnce(
      mockOk({
        data: {
          stopPlace: {
            situations: [],
            estimatedCalls: [
              {
                date: "2026-04-21",
                aimedDepartureTime: "2026-04-21T22:04:00+02:00",
                expectedDepartureTime: "2026-04-21T22:06:00+02:00",
                aimedArrivalTime: "2026-04-21T22:01:00+02:00",
                expectedArrivalTime: "2026-04-21T22:03:00+02:00",
                occupancyStatus: "standingAvailable",
                cancellation: false,
                destinationDisplay: { frontText: "Kongsvinger" },
                quay: {
                  id: "NSR:Quay:571",
                  publicCode: "11",
                  stopPlace: {
                    id: "NSR:StopPlace:337",
                    name: "Oslo S",
                    latitude: 59.910925,
                    longitude: 10.753276,
                    transportMode: ["rail"],
                    transportSubmode: ["unknown"],
                  },
                },
                serviceJourney: {
                  id: "VYG:ServiceJourney:1035_442947-R",
                  line: {
                    id: "VYG:Line:R14",
                    publicCode: "R14",
                    name: "Asker-Oslo S-Kongsvinger",
                    transportMode: "rail",
                    transportSubmode: "unknown",
                    authority: { id: "VYG:Authority:VY", name: "Vy" },
                    operator: { id: "VYG:Operator:VY", name: "VY" },
                    presentation: { colour: "DF2027", textColour: "FFFFFF" },
                  },
                },
                situations: [],
              },
            ],
          },
        },
      }),
    );

    const { getDepartures } = await loadModule();
    const departures = await getDepartures("entur:NSR:StopPlace:337", 60);

    expect(departures).toEqual([
      {
        tripId: "entur:2026-04-21|VYG:ServiceJourney:1035_442947-R",
        route: {
          id: "entur:VYG:Line:R14",
          shortName: "R14",
          longName: "Asker-Oslo S-Kongsvinger",
          mode: "rail",
          color: "DF2027",
        },
        headsign: "Kongsvinger",
        scheduledAt: "2026-04-21T22:04:00+02:00",
        expectedAt: "2026-04-21T22:06:00+02:00",
        delaySeconds: 120,
        platform: "11",
        canceled: false,
        occupancy: "medium",
        remarks: undefined,
      },
    ]);
  });

  it("maps Journey Planner trip patterns to itinerary legs with route and trip ids", async () => {
    mockFetch.mockResolvedValueOnce(
      mockOk({
        data: {
          trip: {
            fromPlace: {
              name: "Nationaltheatret stasjon",
              latitude: 59.915362,
              longitude: 10.727551,
            },
            toPlace: {
              name: "Oslo S",
              latitude: 59.9104,
              longitude: 10.754999,
            },
            tripPatterns: [
              {
                expectedStartTime: "2026-04-21T22:08:16+02:00",
                expectedEndTime: "2026-04-21T22:11:00+02:00",
                duration: 164,
                streetDistance: 0,
                walkTime: 0,
                distance: 1646.89,
                emission: { co2: 43.151 },
                legs: [
                  {
                    id: "leg-1",
                    mode: "rail",
                    transportSubmode: "local",
                    realtime: true,
                    ride: true,
                    expectedStartTime: "2026-04-21T22:08:16+02:00",
                    expectedEndTime: "2026-04-21T22:11:00+02:00",
                    distance: 1646.89,
                    serviceDate: "2026-04-21",
                    fromPlace: {
                      name: "Nationaltheatret stasjon",
                      latitude: 59.915362,
                      longitude: 10.727551,
                      quay: {
                        id: "NSR:Quay:477",
                        publicCode: "3",
                        stopPlace: {
                          id: "NSR:StopPlace:288",
                          name: "Nationaltheatret stasjon",
                          latitude: 59.91539,
                          longitude: 10.728133,
                        },
                      },
                    },
                    toPlace: {
                      name: "Oslo S",
                      latitude: 59.9104,
                      longitude: 10.754999,
                      quay: {
                        id: "NSR:Quay:571",
                        publicCode: "11",
                        stopPlace: {
                          id: "NSR:StopPlace:337",
                          name: "Oslo S",
                          latitude: 59.910925,
                          longitude: 10.753276,
                        },
                      },
                    },
                    fromEstimatedCall: {
                      occupancyStatus: "manySeatsAvailable",
                    },
                    toEstimatedCall: {
                      occupancyStatus: "manySeatsAvailable",
                    },
                    line: {
                      id: "VYG:Line:R13",
                      publicCode: "R13",
                      name: "Drammen-Oslo S-Dal",
                      transportMode: "rail",
                      transportSubmode: "unknown",
                      authority: { id: "VYG:Authority:VY", name: "Vy" },
                      operator: { id: "VYG:Operator:VY", name: "VY" },
                      presentation: { colour: "DF2027", textColour: "FFFFFF" },
                    },
                    serviceJourney: {
                      id: "VYG:ServiceJourney:1669_443361-R",
                      publicCode: null,
                    },
                    pointsOnLink: { points: ENCODED_SHAPE },
                    intermediateEstimatedCalls: [],
                  },
                ],
              },
            ],
          },
        },
      }),
    );

    const { planTrip } = await loadModule();
    const plan = await planTrip({
      from: { lat: 59.915, lng: 10.728 },
      to: { lat: 59.911, lng: 10.753 },
      departureTime: "2026-04-21T20:00:00Z",
    });

    expect(plan).not.toBeNull();
    expect(plan?.provider).toBe("entur");
    expect(plan?.itineraries).toHaveLength(1);
    expect(plan?.itineraries[0]).toMatchObject({
      duration: 164,
      walkDistance: 0,
      transfers: 0,
      co2Grams: 43.151,
    });
    expect(plan?.itineraries[0]?.legs[0]).toMatchObject({
      mode: "rail",
      tripId: "entur:2026-04-21|VYG:ServiceJourney:1669_443361-R",
      routeId: "entur:VYG:Line:R13",
      occupancy: "low",
    });
    expect(plan?.itineraries[0]?.legs[0]?.geometry.coordinates).toEqual([
      [10.728, 59.915],
      [10.753, 59.911],
      [10.77, 59.905],
    ]);
  });

  it("keeps the duration Entur gives a walk separately from the whole trip", async () => {
    const fromPlace = { latitude: 59.915, longitude: 10.728 };
    const toPlace = { latitude: 59.911, longitude: 10.753 };
    const walk = {
      mode: "foot",
      ride: false,
      expectedStartTime: "2026-04-21T08:00:00+02:00",
      expectedEndTime: "2026-04-21T08:03:00+02:00",
      fromPlace,
      toPlace,
      duration: 180,
    };
    const ride = {
      mode: "rail",
      ride: true,
      expectedStartTime: "2026-04-21T08:05:00+02:00",
      expectedEndTime: "2026-04-21T08:10:00+02:00",
      fromPlace: toPlace,
      toPlace: { latitude: 59.924, longitude: 10.77 },
      duration: 300,
      line: { id: "RUT:Line:1", publicCode: "1" },
    };
    mockFetch.mockResolvedValueOnce(
      mockOk({ data: { trip: { tripPatterns: [{ legs: [walk, ride], duration: 600 }] } } }),
    );
    const { planTrip } = await loadModule();
    const plan = await planTrip({
      from: { lat: 59.915, lng: 10.728 },
      to: { lat: 59.924, lng: 10.77 },
    });
    expect(plan?.itineraries[0]?.legs.map((leg) => leg.durationSeconds)).toEqual([180, undefined]);
  });

  it("keeps a flight leg in the itinerary as another mode instead of a bus", async () => {
    const place = (name: string, latitude: number, longitude: number) => ({
      name,
      latitude,
      longitude,
    });
    mockFetch.mockResolvedValueOnce(
      mockOk({
        data: {
          trip: {
            fromPlace: place("Oslo lufthavn", 60.193, 11.097),
            toPlace: place("Tromsø lufthavn", 69.681, 18.919),
            tripPatterns: [
              {
                expectedStartTime: "2026-04-21T08:00:00+02:00",
                expectedEndTime: "2026-04-21T09:55:00+02:00",
                duration: 6900,
                streetDistance: 0,
                legs: [
                  {
                    mode: "air",
                    ride: true,
                    expectedStartTime: "2026-04-21T08:00:00+02:00",
                    expectedEndTime: "2026-04-21T09:55:00+02:00",
                    serviceDate: "2026-04-21",
                    fromPlace: place("Oslo lufthavn", 60.193, 11.097),
                    toPlace: place("Tromsø lufthavn", 69.681, 18.919),
                    line: {
                      id: "AVI:Line:DY_OSL-TOS",
                      publicCode: "DY390",
                      name: "Oslo-Tromsø",
                      transportMode: "air",
                    },
                    serviceJourney: { id: "AVI:ServiceJourney:DY390-01" },
                    intermediateEstimatedCalls: [],
                  },
                ],
              },
            ],
          },
        },
      }),
    );

    const { planTrip } = await loadModule();
    const plan = await planTrip({
      from: { lat: 60.193, lng: 11.097 },
      to: { lat: 69.681, lng: 18.919 },
    });

    expect(plan?.itineraries[0]?.legs).toHaveLength(1);
    expect(plan?.itineraries[0]?.legs[0]).toMatchObject({
      mode: "other",
      route: { shortName: "DY390", longName: "Oslo-Tromsø" },
      routeId: "entur:AVI:Line:DY_OSL-TOS",
    });
  });
});

describe("Entur route, vehicles, journey, and facilities", () => {
  it("maps line detail to a transit route with decoded geometry", async () => {
    mockFetch.mockResolvedValueOnce(
      mockOk({
        data: {
          line: {
            id: "VYG:Line:R14",
            publicCode: "R14",
            name: "Asker-Oslo S-Kongsvinger",
            transportMode: "rail",
            transportSubmode: "unknown",
            authority: { id: "VYG:Authority:VY", name: "Vy" },
            operator: { id: "VYG:Operator:VY", name: "VY" },
            presentation: { colour: "DF2027", textColour: "FFFFFF" },
            journeyPatterns: [
              null,
              {
                id: "VYG:JourneyPattern:R14-1061",
                name: "ASR-KVG",
                directionType: "unknown",
                pointsOnLink: { points: ENCODED_SHAPE },
                quays: [],
              },
            ],
            situations: [],
          },
        },
      }),
    );

    const { getRoute } = await loadModule();
    const route = await getRoute("entur:VYG:Line:R14");

    expect(route).toEqual({
      id: "entur:VYG:Line:R14",
      shortName: "R14",
      longName: "Asker-Oslo S-Kongsvinger",
      mode: "rail",
      color: "DF2027",
      textColor: "FFFFFF",
      operatorName: "VY",
      geometry: {
        type: "LineString",
        coordinates: [
          [10.728, 59.915],
          [10.753, 59.911],
          [10.77, 59.905],
        ],
      },
    });
  });

  it("maps route stop sequences as one-based values", async () => {
    mockFetch.mockResolvedValueOnce(
      mockOk({
        data: {
          line: {
            id: "VYG:Line:R14",
            publicCode: "R14",
            name: "Asker-Oslo S-Kongsvinger",
            transportMode: "rail",
            transportSubmode: "unknown",
            journeyPatterns: [
              null,
              {
                id: "VYG:JourneyPattern:R14-1061",
                name: "ASR-KVG",
                directionType: "unknown",
                pointsOnLink: { points: ENCODED_SHAPE },
                quays: [
                  {
                    id: "NSR:Quay:477",
                    name: "Nationaltheatret",
                    publicCode: "3",
                    latitude: 59.915362,
                    longitude: 10.727551,
                    stopPlace: {
                      id: "NSR:StopPlace:288",
                      name: "Nationaltheatret stasjon",
                      latitude: 59.91539,
                      longitude: 10.728133,
                    },
                  },
                  {
                    id: "NSR:Quay:571",
                    name: "Oslo S",
                    publicCode: "11",
                    latitude: 59.9104,
                    longitude: 10.754999,
                    stopPlace: {
                      id: "NSR:StopPlace:337",
                      name: "Oslo S",
                      latitude: 59.910925,
                      longitude: 10.753276,
                    },
                  },
                ],
              },
            ],
            situations: [],
          },
        },
      }),
    );

    const { getRouteStops } = await loadModule();
    const stops = await getRouteStops("entur:VYG:Line:R14");

    expect(stops.map((stop) => stop.sequence)).toEqual([1, 2]);
    expect(stops[0]).toMatchObject({
      id: "entur:NSR:StopPlace:288",
      name: "Nationaltheatret stasjon",
      platformCode: "3",
    });
  });

  it("maps live vehicles to route and trip scoped vehicle positions", async () => {
    mockFetch.mockResolvedValueOnce(
      mockOk({
        data: {
          vehicles: [
            null,
            {
              vehicleId: "1035-2026-04-21",
              lastUpdated: "2026-04-21T20:05:19.286Z",
              bearing: 91.5,
              speed: 23.4,
              delay: 0,
              monitored: true,
              mode: "RAIL",
              occupancyStatus: "manySeatsAvailable",
              vehicleStatus: "IN_PROGRESS",
              line: {
                lineRef: "VYG:Line:R14",
                lineName: "Asker-Oslo S-Kongsvinger",
                publicCode: "R14",
              },
              serviceJourney: {
                id: "VYG:ServiceJourney:1035_442947-R",
                date: "2026-04-21",
              },
              operator: {
                operatorRef: "VYG:Operator:VY",
                name: "VY",
              },
              codespace: {
                codespaceId: "VYG",
              },
              location: {
                latitude: 59.919183,
                longitude: 10.692515,
              },
              monitoredCall: {
                stopPointRef: "NSR:ScheduledStopPoint:1",
                order: 6,
                vehicleAtStop: false,
              },
            },
          ],
        },
      }),
    );

    const { getVehiclePositions } = await loadModule();
    const vehicles = await getVehiclePositions("entur:VYG:Line:R14");

    expect(vehicles).toEqual([
      {
        id: "entur:vehicle:1035-2026-04-21",
        provider: "entur",
        tripId: "entur:2026-04-21|VYG:ServiceJourney:1035_442947-R",
        routeId: "entur:VYG:Line:R14",
        lat: 59.919183,
        lng: 10.692515,
        bearing: 91.5,
        speed: 23.4,
        label: "1035-2026-04-21",
        currentStopId: "entur:NSR:ScheduledStopPoint:1",
        currentStopSequence: 6,
        updatedAt: "2026-04-21T20:05:19.286Z",
      },
    ]);
  });

  it("maps service journeys to trip-detail stop sequences", async () => {
    mockFetch.mockResolvedValueOnce(
      mockOk({
        data: {
          serviceJourney: {
            id: "VYG:ServiceJourney:1035_442947-R",
            publicCode: null,
            transportMode: "rail",
            transportSubmode: "local",
            pointsOnLink: { points: ENCODED_SHAPE },
            situations: [],
            line: {
              id: "VYG:Line:R14",
              publicCode: "R14",
              name: "Asker-Oslo S-Kongsvinger",
              transportMode: "rail",
              transportSubmode: "unknown",
              authority: { id: "VYG:Authority:VY", name: "Vy" },
              operator: { id: "VYG:Operator:VY", name: "VY" },
              presentation: { colour: "DF2027", textColour: "FFFFFF" },
            },
            journeyPattern: {
              id: "VYG:JourneyPattern:R14-1061",
              name: "ASR-KVG",
              pointsOnLink: { points: ENCODED_SHAPE },
              quays: [],
            },
            quays: [],
            estimatedCalls: [
              {
                quay: {
                  id: "NSR:Quay:477",
                  name: "Nationaltheatret stasjon",
                  publicCode: "3",
                  latitude: 59.915362,
                  longitude: 10.727551,
                  stopPlace: {
                    id: "NSR:StopPlace:288",
                    name: "Nationaltheatret stasjon",
                    latitude: 59.91539,
                    longitude: 10.728133,
                  },
                },
                aimedArrivalTime: "2026-04-21T21:57:00+02:00",
                expectedArrivalTime: "2026-04-21T21:56:32+02:00",
                actualArrivalTime: "2026-04-21T21:56:32+02:00",
                aimedDepartureTime: "2026-04-21T21:58:00+02:00",
                expectedDepartureTime: "2026-04-21T21:59:02+02:00",
                actualDepartureTime: "2026-04-21T21:59:02+02:00",
                occupancyStatus: "manySeatsAvailable",
                cancellation: false,
                forBoarding: true,
                forAlighting: true,
                situations: [],
              },
              {
                quay: {
                  id: "NSR:Quay:571",
                  name: "Oslo S",
                  publicCode: "11",
                  latitude: 59.9104,
                  longitude: 10.754999,
                  stopPlace: {
                    id: "NSR:StopPlace:337",
                    name: "Oslo S",
                    latitude: 59.910925,
                    longitude: 10.753276,
                  },
                },
                aimedArrivalTime: "2026-04-21T22:01:00+02:00",
                expectedArrivalTime: "2026-04-21T21:59:59+02:00",
                actualArrivalTime: "2026-04-21T21:59:59+02:00",
                aimedDepartureTime: "2026-04-21T22:04:00+02:00",
                expectedDepartureTime: "2026-04-21T22:04:44+02:00",
                actualDepartureTime: null,
                occupancyStatus: "manySeatsAvailable",
                cancellation: false,
                forBoarding: true,
                forAlighting: true,
                situations: [],
              },
            ],
          },
        },
      }),
    );

    const { getVehicleJourney } = await loadModule();
    const journey = await getVehicleJourney("entur:2026-04-21|VYG:ServiceJourney:1035_442947-R");

    expect(journey).toMatchObject({
      id: "entur:2026-04-21|VYG:ServiceJourney:1035_442947-R",
      name: "R14",
      provider: "entur",
      occupancy: "low",
    });
    expect(journey?.stops).toHaveLength(2);
    expect(journey?.stops[0]).toMatchObject({
      stopId: "entur:NSR:StopPlace:288",
      platform: "3",
      departed: true,
    });
    expect(journey?.stops[1]).toMatchObject({
      stopId: "entur:NSR:StopPlace:337",
      platform: "11",
    });
  });

  it("maps NSR accessibility, equipment, and parking metadata to facilities", async () => {
    mockFetch
      .mockResolvedValueOnce(
        mockOk({
          id: "NSR:StopPlace:337",
          name: { value: "Oslo S" },
          accessibilityAssessment: {
            limitations: {
              accessibilityLimitation: {
                liftFreeAccess: "TRUE",
                escalatorFreeAccess: "TRUE",
                stepFreeAccess: "TRUE",
                wheelchairAccess: "TRUE",
              },
            },
          },
          placeEquipments: {
            installedEquipmentRefOrInstalledEquipment: [
              { type: "WaitingRoomEquipment" },
              { type: "TicketingEquipment" },
            ],
          },
        }),
      )
      .mockResolvedValueOnce(
        mockOk([
          {
            id: "NSR:Parking:238",
            name: { value: "Oslo S" },
            parkingVehicleTypes: ["PEDAL_CYCLE"],
          },
        ]),
      );

    const { getFacilities } = await loadModule();
    const facilities = await getFacilities("entur:NSR:StopPlace:337");

    expect(facilities).toEqual([
      {
        id: "entur:NSR:StopPlace:337:accessibility:step_free",
        stopId: "entur:NSR:StopPlace:337",
        name: "Step-free access",
        type: "other",
        isAccessible: true,
        provider: "entur",
      },
      {
        id: "entur:NSR:StopPlace:337:accessibility:elevator",
        stopId: "entur:NSR:StopPlace:337",
        name: "Elevator access",
        type: "elevator",
        isAccessible: true,
        provider: "entur",
      },
      {
        id: "entur:NSR:StopPlace:337:accessibility:escalator",
        stopId: "entur:NSR:StopPlace:337",
        name: "Escalator access",
        type: "escalator",
        isAccessible: true,
        provider: "entur",
      },
      {
        id: "entur:NSR:StopPlace:337:amenity:waiting_room:Waiting room",
        stopId: "entur:NSR:StopPlace:337",
        name: "Waiting room",
        type: "other",
        isAccessible: true,
        provider: "entur",
      },
      {
        id: "entur:NSR:StopPlace:337:amenity:ticketing:Ticketing",
        stopId: "entur:NSR:StopPlace:337",
        name: "Ticketing",
        type: "other",
        isAccessible: true,
        provider: "entur",
      },
      {
        id: "NSR:Parking:238",
        stopId: "entur:NSR:StopPlace:337",
        name: "Oslo S",
        type: "bike_storage",
        isAccessible: true,
        provider: "entur",
      },
    ]);
  });

  it("builds parent stop infrastructure from NSR children, parkings, fare zones, and topographic places", async () => {
    mockFetch
      .mockResolvedValueOnce(
        mockOk({
          id: "NSR:StopPlace:59872",
          name: { value: "Oslo S" },
          centroid: { location: { latitude: 59.9109, longitude: 10.7532 } },
          weighting: "PREFERRED_INTERCHANGE",
          topographicPlaceRef: { ref: "KVE:TopographicPlace:0301" },
        }),
      )
      .mockResolvedValueOnce(
        mockOk([
          {
            id: "NSR:StopPlace:337",
            name: { value: "Oslo S rail" },
            centroid: { location: { latitude: 59.9109, longitude: 10.7532 } },
            transportMode: "RAIL",
            stopPlaceType: "RAIL_STATION",
            parentSiteRef: { ref: "NSR:StopPlace:59872" },
            accessibilityAssessment: {
              limitations: { accessibilityLimitation: { stepFreeAccess: "TRUE" } },
            },
            placeEquipments: {
              installedEquipmentRefOrInstalledEquipment: [{ type: "TicketingEquipment" }],
            },
            quays: {
              quayRefOrQuay: [
                {
                  id: "NSR:Quay:571",
                  publicCode: "11",
                  centroid: { location: { latitude: 59.9111, longitude: 10.755 } },
                },
              ],
            },
            tariffZones: { tariffZoneRef: [{ ref: "RUT:FareZone:4" }] },
          },
          {
            id: "NSR:StopPlace:4067",
            name: { value: "Oslo S metro" },
            centroid: { location: { latitude: 59.9115, longitude: 10.7528 } },
            transportMode: "METRO",
            stopPlaceType: "METRO_STATION",
            parentSiteRef: { ref: "NSR:StopPlace:59872" },
            placeEquipments: {
              installedEquipmentRefOrInstalledEquipment: [{ type: "WaitingRoomEquipment" }],
            },
            quays: {
              quayRefOrQuay: [
                {
                  id: "NSR:Quay:7333",
                  publicCode: "1",
                  centroid: { location: { latitude: 59.9115, longitude: 10.7529 } },
                },
              ],
            },
            tariffZones: { tariffZoneRef: [{ ref: "RUT:FareZone:4" }] },
          },
        ]),
      )
      .mockResolvedValueOnce(mockOk([]))
      .mockResolvedValueOnce(
        mockOk([
          {
            id: "NSR:Parking:238",
            name: { value: "Oslo S Bike Parking" },
            parkingVehicleTypes: ["PEDAL_CYCLE"],
            centroid: { location: { latitude: 59.9101, longitude: 10.7518 } },
          },
        ]),
      )
      .mockResolvedValueOnce(mockOk([]))
      .mockResolvedValueOnce(
        mockOk({
          id: "RUT:FareZone:4",
          name: { value: "Zone 1" },
          transportOrganisationRef: { value: { ref: "RUT:Authority:RUT" } },
          privateCode: { value: "227" },
          polygon: { type: "Polygon" },
        }),
      )
      .mockResolvedValueOnce(
        mockOk({
          id: "KVE:TopographicPlace:0301",
          descriptor: { name: { value: "Oslo" } },
          topographicPlaceType: "MUNICIPALITY",
          parentTopographicPlaceRef: { ref: "KVE:TopographicPlace:03" },
        }),
      );

    const { getStopInfrastructure } = await loadModule();
    const infrastructure = await getStopInfrastructure("entur:NSR:StopPlace:59872");

    expect(infrastructure).toMatchObject({
      stopId: "entur:NSR:StopPlace:59872",
      focusLevel: "parent_stop",
      requestedStop: {
        id: "entur:NSR:StopPlace:59872",
        name: "Oslo S",
      },
      childStops: expect.arrayContaining([
        expect.objectContaining({
          id: "entur:NSR:StopPlace:337",
          name: "Oslo S rail",
        }),
        expect.objectContaining({
          id: "entur:NSR:StopPlace:4067",
          name: "Oslo S metro",
        }),
      ]),
      platforms: expect.arrayContaining([
        expect.objectContaining({
          id: "entur:NSR:Quay:571",
          publicCode: "11",
          parentStopId: "entur:NSR:StopPlace:337",
        }),
        expect.objectContaining({
          id: "entur:NSR:Quay:7333",
          publicCode: "1",
          parentStopId: "entur:NSR:StopPlace:4067",
        }),
      ]),
      fareZones: expect.arrayContaining([
        expect.objectContaining({
          id: "RUT:FareZone:4",
          name: "Zone 1",
        }),
      ]),
      parking: expect.arrayContaining([
        expect.objectContaining({
          id: "NSR:Parking:238",
          kind: "bike_parking",
        }),
      ]),
      topographicPlace: {
        id: "KVE:TopographicPlace:0301",
        name: "Oslo",
        placeType: "MUNICIPALITY",
        parentTopographicPlaceId: "KVE:TopographicPlace:03",
      },
    });
    expect(infrastructure?.facts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          label: "Transport modes",
          value: "Rail, Subway",
        }),
      ]),
    );
  });

  it("builds child stop infrastructure with parent and sibling context", async () => {
    mockFetch
      .mockResolvedValueOnce(
        mockOk({
          id: "NSR:StopPlace:337",
          name: { value: "Oslo S rail" },
          centroid: { location: { latitude: 59.9109, longitude: 10.7532 } },
          transportMode: "RAIL",
          stopPlaceType: "RAIL_STATION",
          weighting: "PREFERRED_INTERCHANGE",
          parentSiteRef: { ref: "NSR:StopPlace:59872" },
          topographicPlaceRef: { ref: "KVE:TopographicPlace:0301" },
          accessibilityAssessment: {
            limitations: { accessibilityLimitation: { stepFreeAccess: "TRUE" } },
          },
          placeEquipments: {
            installedEquipmentRefOrInstalledEquipment: [{ type: "TicketingEquipment" }],
          },
          quays: {
            quayRefOrQuay: [
              {
                id: "NSR:Quay:571",
                publicCode: "11",
                centroid: { location: { latitude: 59.9111, longitude: 10.755 } },
                boardingPositions: {
                  boardingPositionRefOrBoardingPosition: [{ publicCode: "A" }, { publicCode: "B" }],
                },
              },
            ],
          },
          tariffZones: { tariffZoneRef: [{ ref: "RUT:FareZone:4" }] },
        }),
      )
      .mockResolvedValueOnce(
        mockOk({
          id: "NSR:StopPlace:59872",
          name: { value: "Oslo S" },
          centroid: { location: { latitude: 59.9109, longitude: 10.7532 } },
        }),
      )
      .mockResolvedValueOnce(
        mockOk([
          {
            id: "NSR:StopPlace:337",
            name: { value: "Oslo S rail" },
            centroid: { location: { latitude: 59.9109, longitude: 10.7532 } },
            transportMode: "RAIL",
            stopPlaceType: "RAIL_STATION",
            parentSiteRef: { ref: "NSR:StopPlace:59872" },
          },
          {
            id: "NSR:StopPlace:4067",
            name: { value: "Oslo S metro" },
            centroid: { location: { latitude: 59.9115, longitude: 10.7528 } },
            transportMode: "METRO",
            stopPlaceType: "METRO_STATION",
            parentSiteRef: { ref: "NSR:StopPlace:59872" },
          },
        ]),
      )
      .mockResolvedValueOnce(mockOk([]))
      .mockResolvedValueOnce(
        mockOk({
          id: "RUT:FareZone:4",
          name: { value: "Zone 1" },
        }),
      )
      .mockResolvedValueOnce(
        mockOk({
          id: "KVE:TopographicPlace:0301",
          descriptor: { name: { value: "Oslo" } },
          topographicPlaceType: "MUNICIPALITY",
        }),
      );

    const { getStopInfrastructure } = await loadModule();
    const infrastructure = await getStopInfrastructure("entur:NSR:StopPlace:337");

    expect(infrastructure).toMatchObject({
      focusLevel: "child_stop",
      canonicalStop: {
        id: "entur:NSR:StopPlace:337",
        name: "Oslo S rail",
      },
      parentStop: {
        id: "entur:NSR:StopPlace:59872",
        name: "Oslo S",
      },
      siblingStops: [
        expect.objectContaining({
          id: "entur:NSR:StopPlace:4067",
          name: "Oslo S metro",
        }),
      ],
      platforms: [
        expect.objectContaining({
          id: "entur:NSR:Quay:571",
          publicCode: "11",
          boardingPositions: ["A", "B"],
        }),
      ],
    });
  });

  it("builds quay infrastructure in the context of the owning stop place", async () => {
    mockFetch
      .mockResolvedValueOnce(
        mockOk({
          id: "NSR:Quay:571",
          publicCode: "11",
          centroid: { location: { latitude: 59.9111, longitude: 10.755 } },
          accessibilityAssessment: {
            limitations: { accessibilityLimitation: { stepFreeAccess: "TRUE" } },
          },
          boardingPositions: {
            boardingPositionRefOrBoardingPosition: [{ publicCode: "A" }],
          },
        }),
      )
      .mockResolvedValueOnce(
        mockOk({
          id: "NSR:StopPlace:337",
          name: { value: "Oslo S rail" },
          centroid: { location: { latitude: 59.9109, longitude: 10.7532 } },
          transportMode: "RAIL",
          stopPlaceType: "RAIL_STATION",
          parentSiteRef: { ref: "NSR:StopPlace:59872" },
          topographicPlaceRef: { ref: "KVE:TopographicPlace:0301" },
          quays: {
            quayRefOrQuay: [
              {
                id: "NSR:Quay:571",
                publicCode: "11",
                centroid: { location: { latitude: 59.9111, longitude: 10.755 } },
              },
            ],
          },
          tariffZones: { tariffZoneRef: [{ ref: "RUT:FareZone:4" }] },
        }),
      )
      .mockResolvedValueOnce(
        mockOk({
          id: "NSR:StopPlace:59872",
          name: { value: "Oslo S" },
          centroid: { location: { latitude: 59.9109, longitude: 10.7532 } },
        }),
      )
      .mockResolvedValueOnce(
        mockOk([
          {
            id: "NSR:StopPlace:337",
            name: { value: "Oslo S rail" },
            centroid: { location: { latitude: 59.9109, longitude: 10.7532 } },
            transportMode: "RAIL",
            stopPlaceType: "RAIL_STATION",
            parentSiteRef: { ref: "NSR:StopPlace:59872" },
            quays: {
              quayRefOrQuay: [
                {
                  id: "NSR:Quay:571",
                  publicCode: "11",
                  centroid: { location: { latitude: 59.9111, longitude: 10.755 } },
                },
              ],
            },
          },
          {
            id: "NSR:StopPlace:4067",
            name: { value: "Oslo S metro" },
            centroid: { location: { latitude: 59.9115, longitude: 10.7528 } },
            transportMode: "METRO",
            stopPlaceType: "METRO_STATION",
            parentSiteRef: { ref: "NSR:StopPlace:59872" },
            quays: {
              quayRefOrQuay: [
                {
                  id: "NSR:Quay:7333",
                  publicCode: "1",
                  centroid: { location: { latitude: 59.9115, longitude: 10.7529 } },
                },
              ],
            },
          },
        ]),
      )
      .mockResolvedValueOnce(mockOk([]))
      .mockResolvedValueOnce(mockOk([]))
      .mockResolvedValueOnce(
        mockOk({
          id: "RUT:FareZone:4",
          name: { value: "Zone 1" },
        }),
      )
      .mockResolvedValueOnce(
        mockOk({
          id: "KVE:TopographicPlace:0301",
          descriptor: { name: { value: "Oslo" } },
          topographicPlaceType: "MUNICIPALITY",
        }),
      );

    const { getStopInfrastructure } = await loadModule();
    const infrastructure = await getStopInfrastructure("entur:NSR:Quay:571");

    expect(infrastructure).toMatchObject({
      focusLevel: "platform",
      requestedStop: {
        id: "entur:NSR:Quay:571",
        level: "platform",
      },
      canonicalStop: {
        id: "entur:NSR:StopPlace:337",
        name: "Oslo S rail",
      },
      parentStop: {
        id: "entur:NSR:StopPlace:59872",
        name: "Oslo S",
      },
      siblingStops: [
        expect.objectContaining({
          id: "entur:NSR:StopPlace:4067",
        }),
      ],
      platforms: [
        expect.objectContaining({
          id: "entur:NSR:Quay:571",
          publicCode: "11",
        }),
        expect.objectContaining({
          id: "entur:NSR:Quay:7333",
          publicCode: "1",
        }),
      ],
    });
  });

  it("falls back to deprecated tariff zones and keeps sparse parent-stop infrastructure usable", async () => {
    mockFetch
      .mockResolvedValueOnce(
        mockOk({
          id: "NSR:StopPlace:999",
          name: { value: "Legacy bus terminal" },
          centroid: { location: { latitude: 59.9, longitude: 10.7 } },
          transportMode: "BUS",
          stopPlaceType: "BUS_STATION",
          polygon: nsrPolygon(59.9, 10.7, 59.9, 10.71, 59.91, 10.71, 59.91, 10.7, 59.9, 10.7),
          tariffZones: { tariffZoneRef: [{ ref: "RUT:TariffZone:1" }] },
        }),
      )
      .mockResolvedValueOnce(mockOk([]))
      .mockResolvedValueOnce(
        mockOk([
          {
            id: "NSR:Parking:124",
            name: { value: "Legacy P+R" },
            parkingVehicleTypes: ["CAR"],
            totalCapacity: 50,
            centroid: { location: { latitude: 59.9005, longitude: 10.7005 } },
          },
        ]),
      )
      .mockResolvedValueOnce(
        mockOk({
          id: "RUT:TariffZone:1",
          name: { value: "Legacy Zone" },
          privateCode: { value: "TZ1" },
          polygon: nsrPolygon(59.89, 10.69, 59.89, 10.72, 59.92, 10.72, 59.92, 10.69, 59.89, 10.69),
        }),
      );

    const { getStopInfrastructure } = await loadModule();
    const infrastructure = await getStopInfrastructure("entur:NSR:StopPlace:999");

    expect(infrastructure?.focusLevel).toBe("parent_stop");
    expect(infrastructure?.childStops).toEqual([]);
    expect(infrastructure?.platforms).toEqual([]);
    expect(infrastructure?.accessibility).toEqual([]);
    expect(infrastructure?.amenities).toEqual([]);
    expect(infrastructure?.parking).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "NSR:Parking:124",
          kind: "park_and_ride",
          capacity: 50,
        }),
      ]),
    );
    expect(infrastructure?.fareZones).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "RUT:TariffZone:1",
          name: "Legacy Zone",
          isDeprecatedTariffZone: true,
        }),
      ]),
    );
    expect(infrastructure?.geometry?.stopArea?.type).toBe("Polygon");
    expect(infrastructure?.geometry?.fareZones).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          fareZoneId: "RUT:TariffZone:1",
          geometry: expect.objectContaining({
            type: "Polygon",
          }),
        }),
      ]),
    );
    expect(infrastructure?.facts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          label: "Transport modes",
          value: "Bus",
        }),
      ]),
    );
  });
});

const contractStop = {
  id: "NSR:StopPlace:337",
  name: "Oslo S",
  latitude: 59.911,
  longitude: 10.753,
  transportMode: ["rail"],
  transportSubmode: ["unknown"],
};
const contractQuay = {
  id: "NSR:Quay:571",
  name: "Oslo S platform 11",
  publicCode: "11",
  latitude: 59.911,
  longitude: 10.753,
  stopPlace: contractStop,
};
const contractLine = {
  id: "VYG:Line:R14",
  publicCode: "R14",
  name: "Oslo–Kongsvinger",
  transportMode: "rail",
  authority: null,
  operator: null,
  presentation: null,
};
function contractCall() {
  return {
    date: "2026-04-21",
    quay: contractQuay,
    aimedArrivalTime: "2026-04-22T00:01:00+02:00",
    expectedArrivalTime: "2026-04-22T00:03:00+02:00",
    aimedDepartureTime: "2026-04-22T00:04:00+02:00",
    expectedDepartureTime: "2026-04-22T00:06:00+02:00",
    actualArrivalTime: null,
    actualDepartureTime: null,
    realtime: true,
    occupancyStatus: "standingAvailable",
    cancellation: true,
    forBoarding: true,
    forAlighting: true,
    destinationDisplay: { frontText: "Kongsvinger" },
    serviceJourney: {
      id: "VYG:ServiceJourney:night",
      line: contractLine,
      quays: [{ name: "Asker stasjon" }],
    },
    situations: [],
  };
}
function contractSituation() {
  return {
    id: "VYG:Situation:1",
    summary: [{ value: "Signal failure", language: "en" }],
    description: [],
    severity: "severe",
    reportType: "incident",
    validityPeriods: [
      { startTime: "2026-04-21T22:00:00Z", endTime: "2026-04-21T23:00:00Z" },
      { startTime: "2026-04-22T22:00:00Z", endTime: null },
      { startTime: null, endTime: "2026-04-23T22:00:00Z" },
    ],
    affects: [
      {
        __typename: "AffectedStopPlaceOnLine",
        line: { id: "VYG:Line:R14" },
        stopPlace: contractStop,
        quay: contractQuay,
      },
    ],
  };
}
function sentVariables(index = 0): Record<string, unknown> {
  return JSON.parse((mockFetch.mock.calls[index]?.[1] as RequestInit).body as string).variables;
}

describe("Entur generated-operation behavior", () => {
  it.each([
    ["departures", "2026-04-22T00:04:00+02:00", "2026-04-22T00:06:00+02:00"],
    ["arrivals", "2026-04-22T00:01:00+02:00", "2026-04-22T00:03:00+02:00"],
  ] as const)(
    "keeps the operating date and %s times on a quay board",
    async (kind, scheduledAt, expectedAt) => {
      mockFetch.mockResolvedValueOnce(
        mockOk({ data: { quay: { situations: [], estimatedCalls: [contractCall()] } } }),
      );
      const mod = await loadModule();
      const rows =
        kind === "arrivals"
          ? await mod.getArrivals("entur:NSR:Quay:571", 15)
          : await mod.getDepartures("entur:NSR:Quay:571", 15);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        tripId: "entur:2026-04-21|VYG:ServiceJourney:night",
        scheduledAt,
        expectedAt,
        delaySeconds: 120,
        canceled: true,
        platform: "11",
        headsign: kind === "arrivals" ? "Asker stasjon" : "Kongsvinger",
      });
      expect(sentVariables()).toMatchObject({
        id: "NSR:Quay:571",
        arrivalDeparture: kind,
        timeRange: 900,
        numberOfDepartures: 45,
      });
    },
  );

  it("looks up a quay and retains its parent identity and platform", async () => {
    mockFetch.mockResolvedValueOnce(mockOk({ data: { quay: contractQuay } }));
    const { getStop } = await loadModule();
    expect(await getStop("entur:NSR:Quay:571")).toMatchObject({
      id: "entur:NSR:Quay:571",
      parentStationId: "entur:NSR:StopPlace:337",
      platformCode: "11",
      modes: ["rail"],
    });
    expect(sentVariables()).toEqual({ id: "NSR:Quay:571" });
  });

  it("keeps valid platforms alongside a nullable quay entry", async () => {
    mockFetch.mockResolvedValueOnce(
      mockOk({ data: { stopPlace: { ...contractStop, quays: [null, contractQuay] } } }),
    );
    const { getStopPlatforms } = await loadModule();
    const platforms = await getStopPlatforms("entur:NSR:StopPlace:337");
    expect(platforms.map((platform) => platform.id)).toEqual(["entur:NSR:Quay:571"]);
  });

  it("requests the full selected timetable day without replacing the service date", async () => {
    mockFetch.mockResolvedValueOnce(
      mockOk({ data: { stopPlace: { situations: [], estimatedCalls: [contractCall()] } } }),
    );
    const { getStopTimetable } = await loadModule();
    const rows = await getStopTimetable("entur:NSR:StopPlace:337", "2026-04-21");
    expect(rows[0]?.tripId).toBe("entur:2026-04-21|VYG:ServiceJourney:night");
    expect(sentVariables()).toMatchObject({
      id: "NSR:StopPlace:337",
      startTime: "2026-04-20T22:00:00.000Z",
      timeRange: 86400,
      numberOfDepartures: 500,
      arrivalDeparture: "departures",
    });
  });

  it.each([
    ["2026-01-15", "2026-01-14T23:00:00.000Z", 24],
    ["2026-03-29", "2026-03-28T23:00:00.000Z", 23],
    ["2026-10-25", "2026-10-24T22:00:00.000Z", 25],
    ["2026-12-31", "2026-12-30T23:00:00.000Z", 24],
  ])("requests the Norwegian calendar day %s", async (date, startTime, hours) => {
    mockFetch.mockResolvedValueOnce(
      mockOk({ data: { stopPlace: { situations: [], estimatedCalls: [] } } }),
    );
    const { getStopTimetable } = await loadModule();
    await getStopTimetable("entur:NSR:StopPlace:337", date);
    expect(sentVariables()).toMatchObject({ startTime, timeRange: hours * 3600 });
  });

  it("asks Entur nothing for a day that does not exist", async () => {
    const { getStopTimetable } = await loadModule();
    await expect(getStopTimetable("entur:NSR:StopPlace:337", "2026-02-30")).rejects.toThrow(
      "2026-02-30",
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each(["route", "stop", "national"] as const)(
    "maps current situation affects and every validity period for %s alerts",
    async (scope) => {
      const situation = contractSituation();
      const data =
        scope === "route"
          ? { line: { situations: [situation] } }
          : scope === "stop"
            ? { stopPlace: { situations: [situation], estimatedCalls: [] } }
            : {
                situations: [
                  situation,
                  {
                    ...situation,
                    id: "far",
                    affects: [
                      {
                        __typename: "AffectedStopPlace",
                        stopPlace: { ...contractStop, latitude: 0, longitude: 0 },
                        quay: null,
                      },
                    ],
                  },
                ],
              };
      mockFetch.mockResolvedValueOnce(mockOk({ data }));
      const mod = await loadModule();
      const alerts =
        scope === "route"
          ? await mod.getRouteAlerts("entur:VYG:Line:R14")
          : scope === "stop"
            ? await mod.getStopAlerts("entur:NSR:StopPlace:337")
            : await mod.getAlerts([10, 59, 11, 60]);
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toMatchObject({
        id: "entur:VYG:Situation:1",
        title: "Signal failure",
        severity: "severe",
        affectedRouteIds: ["entur:VYG:Line:R14"],
        affectedStopIds: ["entur:NSR:StopPlace:337", "entur:NSR:Quay:571"],
        activePeriods: [
          { start: "2026-04-21T22:00:00Z", end: "2026-04-21T23:00:00Z" },
          { start: "2026-04-22T22:00:00Z", end: undefined },
          { start: undefined, end: "2026-04-23T22:00:00Z" },
        ],
      });
    },
  );

  it("maps radar bbox axes and keeps a valid vehicle beside null", async () => {
    mockFetch.mockResolvedValueOnce(
      mockOk({
        data: {
          vehicles: [
            null,
            {
              vehicleId: "night",
              lastUpdated: "2026-04-21T22:00:00Z",
              location: { latitude: 59.911, longitude: 10.753 },
              serviceJourney: { id: "VYG:ServiceJourney:night", date: "2026-04-21" },
            },
          ],
        },
      }),
    );
    const { getVehicleRadar } = await loadModule();
    const rows = await getVehicleRadar([10, 59, 11, 60]);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.tripId).toBe("entur:2026-04-21|VYG:ServiceJourney:night");
    expect(sentVariables()).toEqual({
      minLat: 59,
      minLon: 10,
      maxLat: 60,
      maxLon: 11,
      maxDataAge: "PT30M",
    });
  });

  it("slices journey geometry between requested parent stops", async () => {
    mockFetch.mockResolvedValueOnce(
      mockOk({
        data: {
          serviceJourney: {
            id: "VYG:ServiceJourney:night",
            pointsOnLink: { points: ENCODED_SHAPE },
            estimatedCalls: [
              {
                quay: {
                  ...contractQuay,
                  stopPlace: {
                    ...contractStop,
                    id: "NSR:StopPlace:1",
                    latitude: 59.915,
                    longitude: 10.728,
                  },
                },
              },
              { quay: { ...contractQuay, stopPlace: contractStop } },
            ],
          },
        },
      }),
    );
    const { getLegGeometry } = await loadModule();
    expect(
      await getLegGeometry(
        "entur:2026-04-21|VYG:ServiceJourney:night",
        "entur:NSR:StopPlace:1",
        "entur:NSR:StopPlace:337",
      ),
    ).toEqual({
      type: "LineString",
      coordinates: [
        [10.728, 59.915],
        [10.753, 59.911],
      ],
    });
    expect(sentVariables()).toEqual({ id: "VYG:ServiceJourney:night", date: "2026-04-21" });
  });

  it("requires the planner probe stop and rejects partial GraphQL errors", async () => {
    mockFetch.mockResolvedValueOnce(mockOk({ data: { stopPlace: { id: "NSR:StopPlace:337" } } }));
    mockFetch
      .mockResolvedValueOnce(mockOk({ data: { __typename: "Query" } }))
      .mockResolvedValueOnce(mockOk({ id: "NSR:StopPlace:337" }));
    const { isEnturTransitAvailable } = await loadModule();
    expect(await isEnturTransitAvailable()).toBe(true);
    mockFetch.mockResolvedValueOnce(
      mockOk({
        data: { stopPlace: { id: "NSR:StopPlace:337" } },
        errors: [{ message: "upstream failure" }],
      }),
    );
    mockFetch
      .mockResolvedValueOnce(mockOk({ data: { __typename: "Query" } }))
      .mockResolvedValueOnce(mockOk({ id: "NSR:StopPlace:337" }));
    expect(await isEnturTransitAvailable()).toBe(false);
  });
});

describe("Entur operation request semantics", () => {
  it.each(["NSR:StopPlace:337", "NSR:Quay:571"])(
    "deduplicates line identities for %s",
    async (id) => {
      const data = id.startsWith("NSR:Quay")
        ? { quay: { id, lines: [contractLine, contractLine] } }
        : {
            stopPlace: {
              id,
              quays: [
                null,
                { id: "NSR:Quay:571", lines: [contractLine] },
                { id: "NSR:Quay:572", lines: [contractLine] },
              ],
            },
          };
      mockFetch.mockResolvedValueOnce(mockOk({ data }));
      const { getRoutesForStop } = await loadModule();
      const routes = await getRoutesForStop(`entur:${id}`);
      expect(routes.map((route) => route.id)).toEqual(["entur:VYG:Line:R14"]);
      expect(sentVariables()).toEqual({ id });
    },
  );

  it("uses arrival planning time, requested count and the generated transport-mode input", async () => {
    mockFetch.mockResolvedValueOnce(
      mockOk({
        data: {
          trip: {
            fromPlace: { name: "Origin", latitude: 59.9, longitude: 10.7 },
            toPlace: { name: "Destination", latitude: 60, longitude: 11 },
            tripPatterns: [],
          },
        },
      }),
    );
    const { planTrip } = await loadModule();
    expect(
      await planTrip({
        from: { lat: 59.9, lng: 10.7 },
        to: { lat: 60, lng: 11 },
        departureTime: "2026-04-21T22:00:00Z",
        arrivalTime: "2026-04-21T23:00:00Z",
        modes: ["REGIONAL_RAIL", "SUBWAY", "SUBURBAN"],
        numItineraries: 5,
      }),
    ).toBeNull();
    expect(sentVariables()).toEqual({
      fromLat: 59.9,
      fromLon: 10.7,
      toLat: 60,
      toLon: 11,
      dateTime: "2026-04-21T23:00:00Z",
      arriveBy: true,
      numTripPatterns: 5,
      modes: { transportModes: [{ transportMode: "rail" }, { transportMode: "metro" }] },
    });
  });
});

describe("Entur instance acquisition failure semantics", () => {
  it.each([
    ["searchByName", ["Oslo", 10]],
    ["getStopsNearby", [60, 10, 1000]],
    ["getStop", ["NSR:StopPlace:337"]],
    ["getStopInfrastructure", ["NSR:StopPlace:337"]],
    ["getStopPlatforms", ["NSR:StopPlace:337"]],
    ["getDepartures", ["NSR:StopPlace:337", 60]],
    ["getArrivals", ["NSR:Quay:1", 60]],
    ["getStopTimetable", ["NSR:StopPlace:337", "2026-10-19"]],
    ["getRoutesForStop", ["NSR:StopPlace:337"]],
    ["getRoute", ["RUT:Line:1"]],
    ["getRouteStops", ["RUT:Line:1"]],
    ["planTrip", [{ from: { lat: 60, lng: 10 }, to: { lat: 61, lng: 11 } }]],
    ["getLegGeometry", ["RUT:ServiceJourney:1"]],
    ["getVehicleJourney", ["RUT:ServiceJourney:1", ["RUT:ServiceJourney:2"]]],
    ["getVehiclePositions", ["RUT:Line:1"]],
    ["getVehicleRadar", [[4, 57, 32, 71.5]]],
    ["getRouteAlerts", ["RUT:Line:1"]],
    ["getStopAlerts", ["NSR:StopPlace:337"]],
    ["getAlerts", [[4, 57, 32, 71.5]]],
    ["getFacilities", ["NSR:StopPlace:337"]],
  ])(
    "%s rejects unavailable acquisition instead of synthetic empty success",
    async (method, args) => {
      mockFetch.mockImplementation(async () => new Response("unavailable", { status: 503 }));
      const instance = await loadModule();
      const invoke = instance[method as keyof typeof instance] as (
        ...args: unknown[]
      ) => Promise<unknown>;
      await expect(invoke(...args)).rejects.toMatchObject({ kind: "http", status: 503 });
      expect(mockFetch).toHaveBeenCalledOnce();
    },
  );
  it.each(["children", "parkings", "fare-zones", "topographic-places"])(
    "only treats optional NSR 404 as absence for %s",
    async (branch) => {
      const stop = {
        id: "NSR:StopPlace:337",
        name: { value: "Oslo" },
        centroid: { location: { latitude: 60, longitude: 10 } },
        tariffZones: { tariffZoneRef: [{ ref: "RUT:FareZone:1" }] },
        topographicPlaceRef: { ref: "KVE:TopographicPlace:1" },
      };
      let status = 404;
      mockFetch.mockImplementation(async (input: string) => {
        const path = new URL(input).pathname;
        if (path.includes(branch)) return new Response("optional record", { status });
        return mockOk(
          path.endsWith("/337") || path.endsWith("%3A337")
            ? stop
            : path.includes("children") || path.includes("parkings")
              ? []
              : {},
        );
      });
      const { getStopInfrastructure } = await loadModule();
      expect((await getStopInfrastructure("NSR:StopPlace:337"))?.canonicalStop.name).toBe("Oslo");
      status = 503;
      await expect(getStopInfrastructure("NSR:StopPlace:337")).rejects.toMatchObject({
        kind: "http",
        status: 503,
      });
      status = 429;
      await expect(getStopInfrastructure("NSR:StopPlace:337")).rejects.toMatchObject({
        kind: "http",
        status: 429,
      });
    },
  );
  it("combines caller search cancellation with the generation lifetime and retains its reason", async () => {
    const reason = new Error("search caller left");
    const caller = new AbortController();
    mockFetch.mockImplementation(
      async (_url: string, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          });
        }),
    );
    const { searchByName } = await loadModule();
    const pending = searchByName("Oslo", 10, caller.signal);
    const outcome = expect(pending).rejects.toMatchObject({ kind: "abort", cause: reason });
    await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledOnce());
    caller.abort(reason);
    await outcome;
  });
});
