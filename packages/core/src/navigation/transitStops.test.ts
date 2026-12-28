import { assert, describe, expect, it } from "vitest";
import { transitLegCaptureSchema } from "./mobileProtocol";
import {
  captureTransitLegStops,
  journeyOccupancy,
  journeyStopsWithContributors,
  refreshTransitCaptures,
  selectLegPlatform,
  sliceJourneyToLeg,
} from "./transitStops";

const s = (stopId: string) => ({ stopId, name: stopId });

it("binds original journey indices before slicing and round trips explicit empty stop receipts", () => {
  const source = [{ sourceId: "board", name: "Board" }];
  const stops = journeyStopsWithContributors({
    contributors: source,
    fieldContributors: { "stops.1.name": source, stops: [] },
    stops: ["A", "B", "C"].map((stopId, i) => ({
      ...s(stopId),
      lat: 10,
      lng: 12,
      ...(i === 2 ? { contributors: [] } : {}),
    })),
  });
  const [capture] = captureTransitLegStops(
    [{ tripId: "t", from: { stopId: "B" }, to: { stopId: "C" } }],
    { t: stops },
    10,
  );
  const parsed = transitLegCaptureSchema.parse(capture);
  expect(parsed.stops[0]?.fieldContributors?.name).toEqual(source);
  expect(parsed.stops[1]?.contributors).toEqual([]);
  expect(parsed.stops[1]?.fieldContributors).toBeUndefined();
  expect(
    journeyStopsWithContributors({ contributors: source, stops: [s("A")] })?.[0]?.contributors,
  ).toEqual(source);
  expect(journeyStopsWithContributors({ stops: [s("A")] })?.[0]?.contributors).toBeUndefined();
  expect(
    transitLegCaptureSchema.safeParse({
      ...capture,
      stops: [{ ...parsed.stops[0], contributors: [{ url: "javascript:bad" }] }],
    }).success,
  ).toBe(false);
});

describe("sliceJourneyToLeg", () => {
  it("slices from the board stop to the alight stop inclusive", () => {
    const stops = [s("A"), s("B"), s("C"), s("D")];
    expect(sliceJourneyToLeg(stops, "B", "C").map((x) => x.stopId)).toEqual(["B", "C"]);
  });

  it("matches the alight stop after the board stop on circular routes", () => {
    // A appears twice; boarding at the second A must not match the first as alight.
    const stops = [s("A"), s("B"), s("A"), s("C")];
    expect(sliceJourneyToLeg(stops, "B", "A").map((x) => x.stopId)).toEqual(["B", "A"]);
  });

  it("falls back to the whole list when endpoints are missing", () => {
    const stops = [s("A"), s("B")];
    expect(sliceJourneyToLeg(stops, "X", "Y")).toEqual(stops);
    expect(sliceJourneyToLeg(stops)).toEqual(stops);
  });
});

describe("captureTransitLegStops", () => {
  const journey = [
    { stopId: "a", name: "Alpha", lat: 50.1, lng: 8.6, scheduledDeparture: "10:00" },
    { stopId: "b", name: "Beta", lat: 50.2, lng: 8.7, platform: "3" },
    { stopId: "c", name: "Gamma", lat: 50.3, lng: 8.8, canceled: true },
    { stopId: "d", name: "Delta", lat: 50.4, lng: 8.9 },
  ];
  const legs = [
    { from: { stopId: "x" }, to: { stopId: "y" } }, // walking leg: no tripId
    { tripId: "t1", from: { stopId: "b" }, to: { stopId: "c" } },
  ];

  it("captures only transit legs, keeping the leg index of the itinerary", () => {
    const captures = captureTransitLegStops(legs, { t1: journey }, 1_000);
    expect(captures).toHaveLength(1);
    expect(captures[0]?.legIndex).toBe(1);
    expect(captures[0]?.tripId).toBe("t1");

    expect(captures[0]?.stops.map((s) => s.stopId)).toEqual(["b", "c"]);
    expect(captures[0]?.status).toBe("captured");
  });

  it("keeps a delay apart from the times that the provider gives", () => {
    const at = (stopId: string) => ({ ...s(stopId), lat: 50, lng: 8 });
    const scheduledArrival = "2026-06-18T12:00:00.000Z";
    const legs = [{ tripId: "t1", from: { stopId: "b" }, to: { stopId: "d" } }];
    const captures = captureTransitLegStops(
      legs,
      {
        t1: [
          { ...at("b"), scheduledArrival, delaySeconds: 180 },
          { ...at("c"), delaySeconds: 1e9 },
          { ...at("d"), delaySeconds: "late" as never },
        ],
      },
      1_000,
    );
    const kept = captures[0]?.stops ?? [];
    expect(kept.map(({ delaySeconds }) => delaySeconds)).toEqual([180, undefined, undefined]);
    expect(kept[0]?.expectedArrival).toBeUndefined();

    const onTime = { t1: ["b", "c", "d"].map((stopId) => ({ ...at(stopId), delaySeconds: 0 })) };
    const [renewed] = refreshTransitCaptures(captures, legs, onTime, 2_000);
    expect(renewed?.stops[0]).toMatchObject({ scheduledArrival, delaySeconds: 0 });
  });

  it("keeps schedule, live, platform and cancellation fields", () => {
    const [capture] = captureTransitLegStops(
      [{ tripId: "t1", from: { stopId: "a" }, to: { stopId: "c" } }],
      { t1: journey },
      1_000,
    );
    expect(capture?.stops[0]?.scheduledDeparture).toBe("10:00");
    expect(capture?.stops[1]?.platform).toBe("3");
    expect(capture?.stops[2]?.canceled).toBe(true);
  });

  it("drops journey metadata the engine does not need", () => {
    const noisy = [
      { stopId: "b", name: "Beta", lat: 50.2, lng: 8.7, remarks: ["x"], formation: {} },
      { stopId: "c", name: "Gamma", lat: 50.3, lng: 8.8 },
    ];
    const [capture] = captureTransitLegStops(
      [{ tripId: "t1", from: { stopId: "b" }, to: { stopId: "c" } }],
      { t1: noisy },
      1_000,
    );
    const kept = capture?.stops[0];
    assert.isDefined(kept);
    expect(kept).not.toHaveProperty("remarks");
    expect(kept).not.toHaveProperty("formation");
  });

  it("records a typed missing capture rather than fabricating stops", () => {
    const [capture] = captureTransitLegStops(
      [{ tripId: "t9", from: { stopId: "b" }, to: { stopId: "c" } }],
      {},
      1_000,
    );
    expect(capture?.status).toBe("missing");
    expect(capture?.stops).toEqual([]);
  });

  it("treats an empty journey as missing", () => {
    const [capture] = captureTransitLegStops(
      [{ tripId: "t1", from: { stopId: "b" }, to: { stopId: "c" } }],
      { t1: [] },
      1_000,
    );
    expect(capture?.status).toBe("missing");
  });

  it("stamps every capture with the same capture time", () => {
    const captures = captureTransitLegStops(
      [
        { tripId: "t1", from: { stopId: "a" }, to: { stopId: "b" } },
        { tripId: "t1", from: { stopId: "c" }, to: { stopId: "d" } },
      ],
      { t1: journey },
      4_242,
    );
    expect(captures.map((c) => c.capturedAtMs)).toEqual([4_242, 4_242]);
  });

  it("skips stops without usable coordinates", () => {
    const broken = [
      { stopId: "b", name: "Beta", lat: 50.2, lng: 8.7 },
      { stopId: "bad", name: "Nowhere", lat: 999, lng: 8.8 },
      { stopId: "c", name: "Gamma", lat: 50.3, lng: 8.8 },
    ];
    const [capture] = captureTransitLegStops(
      [{ tripId: "t1", from: { stopId: "b" }, to: { stopId: "c" } }],
      { t1: broken },
      1_000,
    );
    expect(capture?.stops.map((s) => s.stopId)).toEqual(["b", "c"]);
  });

  it("matches the alight stop after the board stop on a circular route", () => {
    const ring = [
      { stopId: "hub", name: "Hub", lat: 50, lng: 8 },
      { stopId: "b", name: "Beta", lat: 50.1, lng: 8.1 },
      { stopId: "hub", name: "Hub", lat: 50, lng: 8 },
    ];
    const [capture] = captureTransitLegStops(
      [{ tripId: "t1", from: { stopId: "b" }, to: { stopId: "hub" } }],
      { t1: ring },
      1_000,
    );
    expect(capture?.stops.map((s) => s.stopId)).toEqual(["b", "hub"]);
  });
});
it("updates stop predictions only when the captured occurrence sequence is unchanged", async () => {
  const legs = [{ tripId: "t1", from: { stopId: "a" }, to: { stopId: "b" } }];
  const original = captureTransitLegStops(
    legs,
    {
      t1: [
        { stopId: "a", name: "A", lat: 0, lng: 0 },
        { stopId: "b", name: "B", lat: 0, lng: 0.01 },
      ],
    },
    1000,
  );
  const next = refreshTransitCaptures(
    original,
    legs,
    {
      t1: [
        { stopId: "a", lat: 0, lng: 0, platform: "4" },
        { stopId: "b", lat: 0, lng: 0.01, expectedArrival: "2026-11-04T10:00:00Z" },
      ],
    },
    2000,
  );
  expect(next[0]?.stops[0]?.name).toBe("A");
  expect(next[0]?.stops[0]?.platform).toBe("4");
  expect(next[0]?.stops[1]?.expectedArrival).toBe("2026-11-04T10:00:00Z");
  expect(
    refreshTransitCaptures(
      original,
      legs,
      {
        t1: [
          { stopId: "a", lat: 0, lng: 0 },
          { stopId: "x", lat: 0, lng: 0.005 },
          { stopId: "b", lat: 0, lng: 0.01 },
        ],
      },
      2000,
    )[0],
  ).toBe(original[0]);
});

it("captures the scheduled boarding occurrence on a loop instead of its earlier visit", () => {
  const [capture] = captureTransitLegStops(
    [
      {
        tripId: "loop",
        from: { stopId: "a" },
        to: { stopId: "b" },
        scheduledStartTime: "2026-11-04T10:30:00Z",
      },
    ],
    {
      loop: [
        {
          stopId: "a",
          name: "First lap",
          lat: 0,
          lng: 0,
          scheduledDeparture: "2026-11-04T10:00:00Z",
        },
        { stopId: "b", lat: 0, lng: 0.01 },
        {
          stopId: "a",
          name: "Second lap",
          lat: 0,
          lng: 0,
          scheduledDeparture: "2026-11-04T10:30:00Z",
        },
        { stopId: "b", lat: 0, lng: 0.01 },
      ],
    },
    1,
  );
  expect(capture?.stops).toHaveLength(2);
  expect(capture?.stops[0]?.name).toBe("Second lap");
});

it("selects captured event evidence and removes superseded bad platform state", async () => {
  const leg = {
    tripId: "t",
    from: { stopId: "a", platformCode: "37" },
    to: { stopId: "b", platformCode: "78" },
  };
  const evidence = { code: "3", kind: "correction" as const, sourceId: "siri" };
  const fresh = captureTransitLegStops(
    [leg],
    {
      t: [
        { stopId: "a", lat: 0, lng: 0, departurePlatform: evidence },
        { stopId: "b", lat: 0, lng: 1, arrivalPlatform: { ...evidence, code: "5 A-C" } },
      ],
    },
    2,
  );
  expect(selectLegPlatform({}, leg, 0, fresh, "departure")).toMatchObject({
    code: "3",
    changed: false,
  });
  expect(selectLegPlatform({}, leg, 0, fresh, "arrival").code).toBe("5 A-C");
  expect(selectLegPlatform({}, { ...leg, tripId: "other" }, 0, fresh, "departure").code).toBe("37");
  // A later itinerary counts, unless it names no platform. Nor do stops without one.
  const refreshedAt = new Date(3).toISOString();
  expect(selectLegPlatform({ refreshedAt }, leg, 0, fresh, "departure").code).toBe("37");
  const unnamed = { ...leg, from: { stopId: "a" } };
  expect(selectLegPlatform({ refreshedAt }, unnamed, 0, fresh, "departure").code).toBe("3");
  const [silent] = structuredClone(fresh);
  assert.isDefined(silent);
  for (const stop of silent.stops) stop.departurePlatform = undefined;
  expect(selectLegPlatform({}, leg, 0, [silent], "departure").code).toBe("37");
  const old = captureTransitLegStops(
    [leg],
    {
      t: [
        { stopId: "a", lat: 0, lng: 0, platform: "37", scheduledPlatform: "37" },
        { stopId: "b", lat: 0, lng: 1, platform: "78", scheduledPlatform: "78" },
      ],
    },
    1,
  );
  const [freshCapture] = fresh;
  assert.isDefined(freshCapture);
  const updated = refreshTransitCaptures(old, [leg], { t: freshCapture.stops }, 3);
  const refreshed = updated[0]?.stops[0];
  assert.isDefined(refreshed);
  expect(refreshed.scheduledPlatform).toBeUndefined();
  expect(selectLegPlatform({}, leg, 0, updated, "departure").code).toBe("3");
});

it("captures only bounded known evidence fields on initial load and refresh", async () => {
  const legs = [{ tripId: "t", from: { stopId: "a" }, to: { stopId: "b" } }];
  const stops = [
    {
      stopId: "a",
      name: "A",
      lat: 0,
      lng: 0,
      departurePlatform: {
        code: "3",
        kind: "correction" as const,
        sourceId: "siri",
        recordedAt: "x".repeat(100),
        futureField: "must not persist",
      },
    },
    { stopId: "b", name: "B", lat: 0, lng: 1 },
  ];
  const original = captureTransitLegStops(legs, { t: stops }, 1);
  expect(transitLegCaptureSchema.safeParse(original[0]).success).toBe(true);
  expect(original[0]?.stops[0]?.departurePlatform).toEqual({
    code: "3",
    kind: "correction",
    sourceId: "siri",
  });
  const malformed = stops[0]?.departurePlatform;
  if (!malformed) throw new Error("Missing fixture platform");
  malformed.code = "x".repeat(65);
  const updated = refreshTransitCaptures(original, legs, { t: stops }, 2);
  const refreshed = updated[0]?.stops[0];
  assert.isDefined(refreshed);
  expect(refreshed.departurePlatform).toBeUndefined();
  expect(transitLegCaptureSchema.safeParse(updated[0]).success).toBe(true);
});
it("changes only realtime field evidence on a matching refresh", async () => {
  const schedule = [{ name: "Static", sourceId: "s" }];
  const live = [{ name: "Live", sourceId: "l" }];
  const legs = [{ tripId: "t", from: { stopId: "A" }, to: { stopId: "B" } }];
  const stops = ["A", "B"].map((stopId) => ({
    ...s(stopId),
    lat: 10,
    lng: 12,
    contributors: schedule,
  }));
  const before = captureTransitLegStops(legs, { t: stops }, 10);
  const unchanged = refreshTransitCaptures(before, legs, { t: stops }, 11);
  expect(unchanged[0]?.stops).toEqual(before[0]?.stops);
  const changed = refreshTransitCaptures(
    before,
    legs,
    { t: stops.map((stop) => ({ ...stop, platform: "7", contributors: live })) },
    20,
  );
  expect(changed[0]?.stops[0]?.fieldContributors).toMatchObject({ name: schedule, platform: live });
  expect(Object.keys(changed[0]?.stops[0]?.fieldContributors ?? {}).sort()).toEqual([
    "lat",
    "lng",
    "name",
    "platform",
    "stopId",
  ]);
  expect(refreshTransitCaptures(changed, legs, {}, 30)).toEqual(changed);
});

it("retains a skipped endpoint and its receipt until the matching stop is reinstated", () => {
  const legs = [{ tripId: "t", from: { stopId: "A" }, to: { stopId: "B" } }];
  const service = [{ sourceId: "operator", name: "Operator" }];
  const board = { ...s("A"), lat: 10, lng: 12 };
  const last = { ...s("B"), lat: 10, lng: 13 };
  const before = captureTransitLegStops(
    legs,
    {
      t: [board, { ...last, canceled: true, contributors: service }],
    },
    10,
  );
  const updated = refreshTransitCaptures(
    before,
    legs,
    { t: [board, { ...last, platform: "4" }] },
    20,
  );
  expect(updated[0]?.stops.at(-1)).toMatchObject({
    canceled: true,
    fieldContributors: { canceled: service, platform: [] },
  });
  const restored = refreshTransitCaptures(
    updated,
    legs,
    { t: [board, { ...last, canceled: false }] },
    30,
  );
  expect(restored[0]?.stops.at(-1)?.canceled).toBe(false);
});

describe("journey crowding", () => {
  const credit = [{ sourceId: "train", name: "Train" }];
  const journey = {
    id: "t",
    name: "Train",
    provider: "rail",
    stops: [],
    occupancy: "medium" as const,
  };
  const freshness = { fetchedAt: "2026-06-01T10:00:00Z", hasRealtimeData: true, isStale: false };
  const envelope = { data: journey, freshness, attributions: credit };
  it("prefers the source's own timestamp and the service field's receipt", () => {
    const serviceInfo = {
      occupancy: "low" as const,
      occupancyUpdatedAt: "2026-06-01T09:59:30Z",
      fieldContributors: { occupancy: [] },
    };
    expect(
      journeyOccupancy("t", {
        ...envelope,
        data: { ...journey, occupancy: undefined, serviceInfo },
      }),
    ).toEqual({
      level: "low",
      observedAtMs: Date.parse(serviceInfo.occupancyUpdatedAt),
      contributors: [],
    });
  });
  it.each([
    { isStale: true },
    { isPartial: true },
    { hasRealtimeData: false },
    { dataAsOf: "bad" },
    { dataAsOf: "2026-06-01T09:56:00Z" },
    { dataAsOf: "2026-06-01T10:01:00Z" },
  ])("ignores unusable freshness %j", (overrides) => {
    expect(
      journeyOccupancy("t", { ...envelope, freshness: { ...freshness, ...overrides } }),
    ).toBeUndefined();
  });
  it("excludes forecasts and unsupported levels", () => {
    const serviceInfo = { occupancySource: "opentransportdata.swiss/occupancy-forecast" };
    expect(
      journeyOccupancy("t", { ...envelope, data: { ...journey, serviceInfo } }),
    ).toBeUndefined();
    expect(
      journeyOccupancy("t", { ...envelope, data: { ...journey, occupancy: "invalid" as never } }),
    ).toBeUndefined();
  });
});

it("keeps a newer crowding report through an older reply on the same ride", () => {
  const legs = [{ tripId: "t", from: { stopId: "a" }, to: { stopId: "b" } }];
  const stops = ["a", "b"].map((stopId) => ({ stopId, name: stopId, lat: 50, lng: 8 }));
  const fresh = { level: "medium" as const, observedAtMs: 2000, contributors: [] };
  const first = captureTransitLegStops(legs, { t: stops }, 0, new Map([["t", fresh]]));
  const older = new Map([["t", { ...fresh, level: "low" as const, observedAtMs: 1000 }]]);
  expect(refreshTransitCaptures(first, legs, { t: stops }, 0, older)[0]?.occupancy).toEqual(fresh);
});
