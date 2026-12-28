import { nth } from "@openmapx/integration-framework/testing";
import { createMotisInstance } from "@openmapx/mobility-core/motis-client";
import { assert, beforeEach, describe, expect, it, vi } from "vitest";

const { planMock } = vi.hoisted(() => ({ planMock: vi.fn() }));
vi.mock("@motis-project/motis-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@motis-project/motis-client")>()),
  plan: planMock,
}));

import { planTrip } from "../adapter.js";

const instance = createMotisInstance({
  baseUrl: "http://motis.test",
  prefix: "ms:",
  provider: "ms",
});

function response() {
  return {
    data: {
      from: { name: "A", lat: 1, lon: 2 },
      to: { name: "B", lat: 3, lon: 4 },
      direct: [],
      itineraries: [],
      previousPageCursor: "previous-cursor",
      nextPageCursor: "next-cursor",
    },
  };
}

describe("MOTIS planner request mapping", () => {
  beforeEach(() => {
    planMock.mockReset().mockResolvedValue(response());
  });

  it("reports an unusable primary response to the orchestrator and accepts a valid empty timetable", async () => {
    const run = () =>
      planTrip(instance, 1, 2, 3, 4, "2026-07-15", "10:00:00", false, 3, { throwOnError: true });
    planMock.mockResolvedValueOnce({
      error: { message: "offline" },
      response: { ok: false, status: 503 },
    });
    await expect(run()).rejects.toThrow();
    await expect(run()).resolves.toBeNull();
  });

  it("looks for stops further away only when no trip is found, on every page", async () => {
    const leg = { from: response().data.from, to: response().data.to };
    const walk = {
      duration: 900,
      legs: [
        {
          ...leg,
          mode: "WALK",
          startTime: "2026-07-15T10:00:00Z",
          endTime: "2026-07-15T10:15:00Z",
        },
      ],
    };
    const answer = (found: object) => ({ data: { ...response().data, ...found } });
    const search = (pageCursor?: string) => {
      planMock.mockClear();
      return planTrip(instance, 1, 2, 3, 4, "2026-07-15", "10:00:00", false, 3, { pageCursor });
    };
    const limits = () =>
      planMock.mock.calls.map(([{ query }]) => [query.maxPreTransitTime, query.maxPostTransitTime]);

    for (const cursor of [undefined, "next-cursor"]) {
      planMock.mockResolvedValueOnce(answer({}));
      planMock.mockResolvedValueOnce(answer({ itineraries: [walk] }));
      expect((await search(cursor))?.itineraries).toHaveLength(1);
      expect(limits()).toEqual([
        [undefined, undefined],
        [2700, 2700],
      ]);
      expect(planMock.mock.calls[1]?.[0].query.pageCursor).toBe(cursor);
    }

    // Close enough to walk all the way, a trip lacks no stop.
    planMock.mockResolvedValueOnce(answer({ direct: [walk] }));
    await search();
    expect(limits()).toHaveLength(1);
  });

  it("offers rides without a known bike rule only when none is known to allow bikes", async () => {
    const place = { name: "Köln", lat: 1, lon: 2, stopId: "stop" };
    const ride = (bikesAllowed: boolean) => ({
      duration: 600,
      legs: [
        {
          mode: "REGIONAL_RAIL",
          tripId: "trip",
          routeShortName: "RE5",
          from: place,
          to: place,
          startTime: "2026-07-15T10:00:00Z",
          endTime: "2026-07-15T10:10:00Z",
          bikesAllowed,
        },
      ],
    });
    const answer = (...itineraries: object[]) => ({ data: { ...response().data, itineraries } });
    const search = () =>
      planTrip(instance, 1, 2, 3, 4, "2026-07-15", "10:00:00", false, 3, {
        requireBikeTransport: true,
        postTransitModes: ["BIKE"],
      });
    planMock.mockResolvedValueOnce(answer(ride(true)));
    expect((await search())?.itineraries[0]?.invalidRequirements).toBeUndefined();
    expect(planMock).toHaveBeenCalledTimes(1);

    const searches = () =>
      planMock.mock.calls.map(([{ query }]) => [
        query.requireBikeTransport,
        query.maxPreTransitTime,
        query.maxPostTransitTime,
        query.postTransitModes,
      ]);

    // A ride that takes the bike for certain counts more than a stop close by.
    planMock.mockClear();
    planMock.mockResolvedValueOnce(answer()).mockResolvedValueOnce(answer(ride(true)));
    expect((await search())?.itineraries[0]?.invalidRequirements).toBeUndefined();
    expect(searches()).toEqual([
      [true, undefined, undefined, ["BIKE"]],
      [true, 2700, 2700, ["BIKE"]],
    ]);

    planMock.mockClear();
    planMock
      .mockResolvedValueOnce(answer())
      .mockResolvedValueOnce(answer())
      .mockResolvedValueOnce(answer(ride(false)));
    expect((await search())?.itineraries[0]?.invalidRequirements).toEqual(["bikeTransport"]);
    expect(searches().slice(2)).toEqual([[undefined, undefined, undefined, ["BIKE"]]]);

    planMock.mockClear();
    for (let i = 0; i < 3; i++) planMock.mockResolvedValueOnce(answer());
    planMock.mockResolvedValueOnce(answer(ride(false)));
    expect((await search())?.itineraries[0]?.invalidRequirements).toEqual(["bikeTransport"]);
    expect(searches()[3]).toEqual([undefined, 2700, 2700, ["BIKE"]]);
  });

  it("separates unusable plan rows from mixed results and unrequested direct walks", async () => {
    const run = () =>
      planTrip(instance, 1, 2, 3, 4, "2026-07-15", "10:00:00", false, 3, { throwOnError: true });
    const { from, to } = response().data;
    const journey = (destination: object) => ({
      startTime: "2026-07-15T10:00:00Z",
      endTime: "2026-07-15T10:15:00Z",
      duration: 900,
      transfers: 0,
      legs: [
        {
          mode: "BUS",
          from,
          to: destination,
          duration: 900,
          startTime: "2026-07-15T10:00:00Z",
          endTime: "2026-07-15T10:15:00Z",
        },
      ],
    });
    const invalid = journey({ name: "missing coordinates" });
    const valid = journey(to);
    planMock.mockResolvedValueOnce({
      data: { ...response().data, itineraries: [{ ...valid, legs: [] }] },
    });
    await expect(run()).rejects.toThrow("no usable itineraries");
    planMock.mockResolvedValueOnce({ data: { ...response().data, itineraries: [invalid] } });
    await expect(run()).rejects.toThrow();
    planMock.mockResolvedValueOnce({ data: { ...response().data, itineraries: [invalid, valid] } });
    expect((await run())?.itineraries).toHaveLength(1);
    planMock.mockResolvedValueOnce({
      data: {
        ...response().data,
        direct: [{ ...valid, legs: valid.legs.map((leg) => ({ ...leg, mode: "WALK" })) }],
      },
    });
    expect((await run())?.itineraries).toHaveLength(0);
  });

  it("maps bounded controls and scoped rental filters without weakening return constraints", async () => {
    await planTrip(instance, 1, 2, 3, 4, "2026-07-15", "10:00:00", false, 3, {
      modes: ["BUS"],
      wheelchair: true,
      preTransitModes: ["RENTAL"],
      postTransitModes: ["RENTAL"],
      directModes: ["RENTAL"],
      maxTransfers: 2,
      transferBuffer: "relaxed",
      requireBikeTransport: true,
      bikeHillPreference: "strongly-avoid",
      pageCursor: "opaque-cursor",
      detailedLegs: true,
      detailedTransfers: true,
      useRoutedTransfers: true,
      rentalFilters: {
        direct: {
          formFactors: ["BICYCLE", "CARGO_BICYCLE"],
          providerIds: ["direct-provider"],
          groupIds: ["direct-group"],
          source: "local",
          instance: "ms",
          datasetEpoch: "epoch",
        },
        preTransit: {
          formFactors: ["SCOOTER_STANDING"],
          propulsionTypes: ["ELECTRIC"],
          providerIds: ["pre-provider"],
          groupIds: ["pre-group"],
          source: "local",
          instance: "ms",
          datasetEpoch: "epoch",
        },
        postTransit: {
          formFactors: ["CAR"],
          providerIds: ["post-provider"],
          groupIds: ["post-group"],
          source: "local",
          instance: "ms",
          datasetEpoch: "epoch",
        },
      },
    });

    const query = nth(planMock.mock.calls, 0)[0].query;
    expect(query).toMatchObject({
      maxTransfers: 2,
      minTransferTime: 3,
      additionalTransferTime: 2,
      pedestrianProfile: "WHEELCHAIR",
      requireBikeTransport: true,
      elevationCosts: "HIGH",
      pageCursor: "opaque-cursor",
      detailedLegs: true,
      detailedTransfers: true,
      useRoutedTransfers: true,
      directRentalFormFactors: ["BICYCLE", "CARGO_BICYCLE"],
      directRentalProviders: ["direct-provider"],
      directRentalProviderGroups: ["direct-group"],
      preTransitRentalFormFactors: ["SCOOTER_STANDING"],
      preTransitRentalPropulsionTypes: ["ELECTRIC"],
      preTransitRentalProviders: ["pre-provider"],
      preTransitRentalProviderGroups: ["pre-group"],
      postTransitRentalFormFactors: ["CAR"],
      postTransitRentalProviders: ["post-provider"],
      postTransitRentalProviderGroups: ["post-group"],
    });
    expect(query).not.toHaveProperty("ignoreDirectRentalReturnConstraints");
    expect(query).not.toHaveProperty("ignorePreTransitRentalReturnConstraints");
    expect(query).not.toHaveProperty("ignorePostTransitRentalReturnConstraints");
  });

  it.each([
    ["standard", undefined, undefined],
    ["relaxed", 3, 2],
    ["extra", 5, 5],
  ] as const)("maps the %s transfer preset", async (preset, min, additional) => {
    await planTrip(instance, 1, 2, 3, 4, "2026-07-15", "10:00:00", false, 3, {
      transferBuffer: preset,
    });
    const query = nth(planMock.mock.calls, 0)[0].query;
    expect(query.minTransferTime).toBe(min);
    expect(query.additionalTransferTime).toBe(additional);
  });

  it("names a ride's destination and train the way riders know them", async () => {
    const place = (name: string) => ({ name, lat: 1, lon: 2, stopId: name });
    const mapped = async (leg: Record<string, unknown>) => {
      const ride = {
        mode: "HIGHSPEED_RAIL",
        from: place("München Hbf"),
        to: place("Verona Porta Nuova"),
        startTime: "2026-07-15T10:00:00Z",
        endTime: "2026-07-15T15:00:00Z",
        routeShortName: "89",
        legGeometry: { points: "", precision: 6, length: 0 },
        ...leg,
      };
      const itinerary = { duration: 900, startTime: "", endTime: "", transfers: 0, legs: [ride] };
      planMock.mockResolvedValue({ data: { ...response().data, itineraries: [itinerary] } });
      const plan = await planTrip(instance, 1, 2, 3, 4, "2026-07-15", "10:00:00");
      return plan?.itineraries[0]?.legs[0];
    };
    // A feed that ends the train at the border, where it runs on.
    const kufstein = { headsign: "Kufstein", tripTo: place("Kufstein") };
    expect((await mapped({ ...kufstein, intermediateStops: [place("Kufstein")] }))?.headsign).toBe(
      "Verona Porta Nuova",
    );
    expect((await mapped({ ...kufstein, to: place("Rosenheim") }))?.headsign).toBe("Kufstein");
    expect((await mapped({ headsign: "", tripTo: place("Bologna") }))?.headsign).toBe("Bologna");
    expect((await mapped({}))?.headsign).toBeUndefined();

    expect((await mapped({ tripShortName: "026839" }))?.tripShortName).toBe("26839");
    expect((await mapped({ displayName: "RE5 (79022)" }))?.tripShortName).toBe("79022");
    expect((await mapped({ tripShortName: "KADO28" }))?.tripShortName).toBe("KADO28");
    expect((await mapped({ tripShortName: "TL275900" }))?.tripShortName).toBeUndefined();
    expect(
      (await mapped({ mode: "BUS", tripShortName: "26833356" }))?.tripShortName,
    ).toBeUndefined();
  });

  it("takes only rides for cancelled, not the walk between two running trains", async () => {
    const at = (name: string) => ({ name, lat: 52, lon: 8 });
    const leg = (mode: string, routeShortName?: string, cancelled = false) => ({
      mode,
      routeShortName,
      cancelled,
      startTime: "2026-12-27T08:00:00Z",
      endTime: "2026-12-27T08:10:00Z",
      from: at("A"),
      to: at("B"),
    });
    planMock.mockResolvedValueOnce({
      data: {
        itineraries: [
          {
            duration: 1800,
            legs: [
              leg("HIGHSPEED_RAIL", "ICE 654"),
              leg("WALK", undefined, true),
              leg("REGIONAL_RAIL", "RE82", true),
            ],
          },
        ],
      },
    });
    const mapped = await planTrip(instance, 1, 2, 3, 4, "2026-12-27", "08:00:00");
    expect(mapped?.itineraries[0]?.legs.map((l) => l.cancelled)).toEqual([false, undefined, true]);
  });

  it("maps transit-leg realtime metadata MOTIS otherwise drops", async () => {
    planMock.mockResolvedValue({
      data: {
        ...response().data,
        itineraries: [
          {
            id: "itinerary-2",
            duration: 900,
            startTime: "2026-07-15T10:00:00Z",
            endTime: "2026-07-15T10:15:00Z",
            transfers: 0,
            legs: [
              {
                mode: "REGIONAL_RAIL",
                from: {
                  name: "Aachen Hbf",
                  lat: 1,
                  lon: 2,
                  stopId: "aachen",
                  stopCode: "AACHN",
                  track: "3",
                  scheduledTrack: "5",
                },
                to: {
                  name: "Köln Hbf",
                  lat: 3,
                  lon: 4,
                  stopId: "koeln",
                  track: "9",
                  scheduledTrack: "9",
                },
                duration: 900,
                startTime: "2026-07-15T10:04:00Z",
                endTime: "2026-07-15T10:19:00Z",
                scheduledStartTime: "2026-07-15T10:00:00Z",
                scheduledEndTime: "2026-07-15T10:15:00Z",
                realTime: true,
                scheduled: true,
                headsign: "Köln Messe/Deutz",
                category: { id: "re", name: "Regional", shortName: "RE" },
                tripShortName: "10123",
                agencyName: "DB Regio",
                routeShortName: "RE1",
                routeColor: "#0000ff",
                routeTextColor: "#ffffff",
                legGeometry: { points: "", precision: 6, length: 0 },
                alerts: [
                  {
                    headerText: "Elevator out of service",
                    descriptionText: "Use stairs at platform 5.",
                    severityLevel: "WARNING",
                    cause: "MAINTENANCE",
                    url: "https://example.test/alert",
                    impactPeriod: [{ start: "2026-07-15T09:00:00Z", end: "2026-07-15T18:00:00Z" }],
                  },
                  {
                    headerText: "Line closed next month",
                    descriptionText: "Buses replace trains.",
                    impactPeriod: [{ start: "2026-08-15T09:00:00Z", end: "2026-08-20T18:00:00Z" }],
                  },
                ],
              },
            ],
          },
        ],
      },
    });

    const mapped = await planTrip(instance, 1, 2, 3, 4, "2026-07-15", "10:00:00");
    const leg = mapped?.itineraries[0]?.legs[0];
    expect(leg?.headsign).toBe("Köln Messe/Deutz");
    // Vehicle identity + stop signage code kept (previously dropped).
    expect(leg?.category).toBe("RE");
    expect(leg?.tripShortName).toBe("10123");
    expect(leg?.operatorName).toBe("DB Regio");
    expect(leg?.from.stopCode).toBe("AACHN");
    // Realtime track wins for the displayed platform, but the scheduled track
    // is kept separately so a platform change (5 → 3) is derivable.
    expect(leg?.from.platformCode).toBe("3");
    expect(leg?.from.scheduledPlatformCode).toBe("5");
    expect(leg?.to.platformCode).toBe("9");
    expect(leg?.to.scheduledPlatformCode).toBe("9");
    // Scheduled leg times kept alongside realtime, so a 4-min delay is derivable.
    expect(leg?.scheduledStartTime).toBe("2026-07-15T10:00:00Z");
    expect(leg?.scheduledEndTime).toBe("2026-07-15T10:15:00Z");
    // Service alerts are attached to the leg (previously dropped in planning),
    // keeping the url + cause the old mapper discarded. Those of other days are left out.
    expect(leg?.alerts).toHaveLength(1);
    expect(leg?.alerts?.[0]).toMatchObject({
      title: "Elevator out of service",
      severity: "warning",
      cause: "MAINTENANCE",
      url: "https://example.test/alert",
      affectedRouteIds: [],
    });
    // Route text colour kept (hash-stripped) for readable pill contrast.
    expect(leg?.route?.color).toBe("0000ff");
    expect(leg?.route?.textColor).toBe("ffffff");
  });

  it("preserves MOTIS identifiers, paging, levels, steps, flags, elevation, and rental returns", async () => {
    planMock.mockResolvedValue({
      data: {
        ...response().data,
        itineraries: [
          {
            id: "itinerary-1",
            duration: 600,
            startTime: "2026-07-15T10:00:00Z",
            endTime: "2026-07-15T10:10:00Z",
            transfers: 0,
            legs: [
              {
                mode: "RENTAL",
                from: { name: "Lower", lat: 1, lon: 2, level: -1, stopId: "from" },
                to: { name: "Upper", lat: 3, lon: 4, level: 1, stopId: "to" },
                duration: 600,
                startTime: "2026-07-15T10:00:00Z",
                endTime: "2026-07-15T10:10:00Z",
                scheduledStartTime: "2026-07-15T10:00:00Z",
                scheduledEndTime: "2026-07-15T10:10:00Z",
                realTime: true,
                scheduled: true,
                distance: 1200,
                cancelled: false,
                bikesAllowed: true,
                wheelchairAccessible: "ACCESSIBLE",
                legGeometry: { points: "", precision: 6, length: 0 },
                steps: [
                  {
                    relativeDirection: "ELEVATOR",
                    distance: 10,
                    fromLevel: -1,
                    toLevel: 1,
                    polyline: { points: "", precision: 6, length: 0 },
                    streetName: "",
                    exit: "",
                    stayOn: false,
                    area: false,
                    elevationUp: 8,
                    elevationDown: 1,
                  },
                ],
                rental: {
                  providerId: "provider",
                  providerGroupId: "group",
                  systemId: "system",
                  formFactor: "BICYCLE",
                  propulsionType: "ELECTRIC_ASSIST",
                  returnConstraint: "ROUNDTRIP_STATION",
                },
              },
            ],
          },
        ],
      },
    });

    const mapped = await planTrip(instance, 1, 2, 3, 4, "2026-07-15", "10:00:00", false, 3, {
      directModes: ["RENTAL"],
      datasetEpoch: "epoch-42",
    });
    expect(mapped).toMatchObject({
      provider: "ms",
      source: "transit-motis-local",
      instance: "ms",
      datasetEpoch: "epoch-42",
      previousPageCursor: "previous-cursor",
      nextPageCursor: "next-cursor",
      itineraries: [
        {
          id: "itinerary-1",
          datasetEpoch: "epoch-42",
          ascentMeters: 8,
          descentMeters: 1,
          legs: [
            {
              realtime: true,
              wheelchairAccessible: true,
              from: { level: -1 },
              to: { level: 1 },
              steps: [{ instruction: "ELEVATOR", elevator: true, ascentMeters: 8 }],
              rental: {
                providerId: "provider",
                providerGroupId: "group",
                formFactor: "BICYCLE",
                propulsionType: "ELECTRIC_ASSIST",
                returnConstraint: "ROUNDTRIP_STATION",
              },
            },
          ],
        },
      ],
    });
  });
});

import { composeTransitAlternative } from "@openmapx/mobility-core/transit-alternative";
// Reduced captured public responses: the actual overtaken RE1 must survive the entire adapter.
import incident from "./fixtures/re1-overtaken.json";

it("shows RE1 26839 without a ticket filter and preserves a selectable Eurostar replacement", async () => {
  planMock
    .mockReset()
    .mockResolvedValueOnce({ data: incident.primary })
    .mockResolvedValueOnce({ data: incident.regional });
  const result = await planTrip(
    instance,
    50.76776,
    6.09139,
    50.94303,
    6.95873,
    "2026-11-06",
    "20:41:00",
    false,
    3,
    { regionalAlternatives: true },
  );
  assert.exists(result);
  const re1 = result.itineraries.find((it) => it.legs.some((l) => l.tripShortName === "26839"));
  assert.isDefined(re1);
  expect(re1).toMatchObject({
    startTime: "2026-11-06T20:50:00Z",
    endTime: "2026-11-06T21:45:00Z",
    regionalOnly: true,
  });
  expect(
    result.itineraries.filter((it) => it.legs.some((l) => l.route?.shortName === "RE9")),
  ).toHaveLength(1);
  const eurostar = result.itineraries.find((it) =>
    it.legs.some((l) => l.tripShortName === "9477" || l.route?.shortName.includes("9477")),
  );
  assert.isDefined(eurostar);
  const replacement = composeTransitAlternative(eurostar, 1, 1);
  assert.exists(replacement);
  expect(replacement).toMatchObject({
    startTime: re1.startTime,
    endTime: re1.endTime,
    transfers: 0,
    regionalOnly: true,
  });
  expect(nth(replacement.legs, 1).tripId).toContain("3469151921");
  expect(nth(replacement.legs, 1).geometry.coordinates.length).toBeGreaterThan(2);
  expect(replacement).not.toHaveProperty("id");
});
