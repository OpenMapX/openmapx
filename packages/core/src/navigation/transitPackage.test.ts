import { assert, describe, expect, it } from "vitest";
import {
  buildTransitNavigationPackage,
  stripTransitSecretsForSnapshot,
  transitItineraryFingerprint,
} from "./transitPackage";

const CAPTURED_AT = 1_700_000_100_000;
const TOKEN = "tok_rotating_secret_value";

function place(stopId: string, name: string) {
  return { stopId, name, lat: 50.11, lng: 8.68 };
}

function itinerary(overrides: Record<string, unknown> = {}) {
  return {
    startTime: "2026-08-09T08:00:00Z",
    endTime: "2026-08-09T08:45:00Z",
    durationSeconds: 2_700,
    refreshToken: TOKEN,
    legs: [
      {
        mode: "walking",
        from: place("origin", "Home"),
        to: place("stop-a", "Hauptbahnhof"),
        startTime: "2026-08-09T08:00:00Z",
        endTime: "2026-08-09T08:08:00Z",
        durationSeconds: 480,
      },
      {
        mode: "rail",
        route: { id: "route-1", shortName: "S1" },
        tripId: "trip-1",
        from: place("stop-a", "Hauptbahnhof"),
        to: place("stop-d", "Messe"),
        startTime: "2026-08-09T08:10:00Z",
        endTime: "2026-08-09T08:40:00Z",
        scheduledStartTime: "2026-08-09T08:10:00Z",
        scheduledEndTime: "2026-08-09T08:40:00Z",
        durationSeconds: 1_800,
      },
      {
        mode: "walking",
        from: place("stop-d", "Messe"),
        to: place("destination", "Office"),
        startTime: "2026-08-09T08:40:00Z",
        endTime: "2026-08-09T08:45:00Z",
        durationSeconds: 300,
      },
    ],
    ...overrides,
  } as never;
}

const JOURNEYS = {
  "trip-1": [
    { stopId: "stop-a", name: "Hauptbahnhof", lat: 50.11, lng: 8.68 },
    { stopId: "stop-b", name: "Galluswarte", lat: 50.11, lng: 8.66 },
    { stopId: "stop-c", name: "Messe West", lat: 50.11, lng: 8.65 },
    { stopId: "stop-d", name: "Messe", lat: 50.11, lng: 8.64 },
  ],
};

const SETTINGS = { voiceEnabled: true, keepScreenOn: true };

function build(overrides: Record<string, unknown> = {}) {
  return buildTransitNavigationPackage({
    itinerary: itinerary(),
    journeys: JOURNEYS,
    locale: "en",
    units: "metric",
    settings: SETTINGS,
    capturedAtMs: CAPTURED_AT,
    ...overrides,
  } as never);
}

describe("buildTransitNavigationPackage", () => {
  it("captures the board-to-alight slice of each ride", () => {
    const result = build();

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.startPackage.captures).toHaveLength(1);
    expect(result.startPackage.itinerary).toEqual(itinerary());
    const capture = result.startPackage.captures.find((entry) => entry.tripId === "trip-1");
    expect(capture?.status).toBe("captured");
    expect(capture?.stops.map((stop) => stop.stopId)).toEqual([
      "stop-a",
      "stop-b",
      "stop-c",
      "stop-d",
    ]);
  });

  it("records a missing capture rather than inventing stops", () => {
    // A journey the server could not supply must be distinguishable from a ride
    // that genuinely makes no intermediate stops.
    const result = build({ journeys: {} });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const capture = result.startPackage.captures[0];
    assert.isDefined(capture);
    expect(capture.status).toBe("missing");
    expect(capture.stops).toEqual([]);
  });

  it("carries the locale, units and settings it was given", () => {
    const result = build({ locale: "de", units: "imperial" });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.startPackage.locale).toBe("de");
    expect(result.startPackage.units).toBe("imperial");
    expect(result.startPackage.settings).toEqual(SETTINGS);
  });

  it("carries replan options only when they exist", () => {
    const withoutOptions = build();
    expect(withoutOptions.ok).toBe(true);
    if (!withoutOptions.ok) throw new Error("valid fixture rejected");
    expect(withoutOptions.startPackage.replanOptions).toBeUndefined();

    const withOptions = build({ replanOptions: { wheelchairRequired: true, maxTransfers: 2 } });
    expect(withOptions.ok).toBe(true);
    if (!withOptions.ok) return;
    expect(withOptions.startPackage.replanOptions).toEqual({
      wheelchairRequired: true,
      maxTransfers: 2,
    });
  });

  it("refuses an itinerary with nowhere to go", () => {
    expect(build({ itinerary: itinerary({ legs: [] }) })).toEqual({
      ok: false,
      code: "no-destination",
    });
  });

  it.each([
    ["an unsupported locale", { locale: "fr" }],
    ["an unsupported unit", { units: "furlongs" }],
    ["incomplete settings", { settings: { voiceEnabled: true } }],
  ])("refuses %s", (_label, overrides) => {
    expect(build(overrides)).toEqual({ ok: false, code: "invalid-package" });
  });
});

/** The ride leg of the fixture itinerary, viewed as a plain record. */
function rideLeg(itinerary: { legs: Array<Record<string, unknown>> }): Record<string, unknown> {
  const leg = itinerary.legs[1];
  assert.isDefined(leg);
  return leg;
}

describe("transitItineraryFingerprint", () => {
  it("does not change when a live time moves", () => {
    // This is the whole point: a refresh that reports a delay must not read as a
    // different journey, or progress would be discarded every thirty seconds.
    const delayed = itinerary() as unknown as { legs: Array<Record<string, unknown>> };
    rideLeg(delayed).startTime = "2026-08-09T08:14:00Z";
    rideLeg(delayed).endTime = "2026-08-09T08:44:00Z";

    expect(transitItineraryFingerprint(delayed as never)).toBe(
      transitItineraryFingerprint(itinerary()),
    );
  });

  it("does not change when the refresh token rotates", () => {
    expect(transitItineraryFingerprint(itinerary({ refreshToken: "tok_new" }))).toBe(
      transitItineraryFingerprint(itinerary()),
    );
  });

  it("changes when the trip itself changes", () => {
    const other = itinerary() as unknown as { legs: Array<Record<string, unknown>> };
    rideLeg(other).tripId = "trip-2";

    expect(transitItineraryFingerprint(other as never)).not.toBe(
      transitItineraryFingerprint(itinerary()),
    );
  });

  it("changes when a scheduled time changes", () => {
    const other = itinerary() as unknown as { legs: Array<Record<string, unknown>> };
    rideLeg(other).scheduledStartTime = "2026-08-09T09:10:00Z";

    expect(transitItineraryFingerprint(other as never)).not.toBe(
      transitItineraryFingerprint(itinerary()),
    );
  });

  it("changes when a leg is added or removed", () => {
    const other = itinerary() as unknown as { legs: unknown[] };
    other.legs.pop();

    expect(transitItineraryFingerprint(other as never)).not.toBe(
      transitItineraryFingerprint(itinerary()),
    );
  });
});

describe("stripTransitSecretsForSnapshot", () => {
  it("removes the rotating token from an itinerary", () => {
    const stripped = stripTransitSecretsForSnapshot(itinerary());

    expect(JSON.stringify(stripped)).not.toContain(TOKEN);
    const { refreshToken: _token, ...visible } = itinerary() as unknown as Record<string, unknown>;
    expect(stripped).toEqual(visible);
    expect((stripped as { refreshToken?: string }).refreshToken).toBeUndefined();
  });

  it("removes a token the server nested anywhere", () => {
    // Key-based rather than shape-based, so moving the field server-side does
    // not silently start leaking it.
    const nested = { a: { b: [{ c: { refreshToken: TOKEN } }] } };

    expect(JSON.stringify(stripTransitSecretsForSnapshot(nested))).not.toContain(TOKEN);
  });

  it("leaves a value that is not an object alone", () => {
    expect(stripTransitSecretsForSnapshot("plain")).toBe("plain");
    expect(stripTransitSecretsForSnapshot(42)).toBe(42);
    expect(stripTransitSecretsForSnapshot(null)).toBeNull();
  });

  it("filters every token key at depth while keeping the visible data and the original", () => {
    const leaf = { name: "Messe", refreshToken: TOKEN, refresh_token: TOKEN, token: TOKEN };
    let deep: unknown = [leaf];
    for (let i = 0; i < 100; i++) deep = { nested: deep };

    const snapshot = JSON.stringify(stripTransitSecretsForSnapshot(deep));
    expect(snapshot).not.toContain(TOKEN);
    expect(snapshot).toContain('[{"name":"Messe"}]');
    expect(leaf.refreshToken).toBe(TOKEN);
  });

  it("projects long chains without using the call stack", () => {
    type Link = { next?: Link; token?: string; label?: string };
    let chain: Link = { token: TOKEN, label: "end" };
    for (let i = 0; i < 20_000; i++) chain = { next: chain };

    let end = stripTransitSecretsForSnapshot(chain);
    while (end.next) end = end.next;
    expect(end).toEqual({ label: "end" });
  });

  it("removes the token from a built package before it is published", () => {
    const result = build();

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // The package itself keeps it — native is its exclusive consumer.
    expect(JSON.stringify(result.startPackage)).toContain(TOKEN);
    expect(JSON.stringify(stripTransitSecretsForSnapshot(result.startPackage))).not.toContain(
      TOKEN,
    );
  });
});

it("omits alternative replacement geometry from the native bridge while retaining risk summaries", () => {
  const source = itinerary() as unknown as { legs: Array<Record<string, unknown>> };
  const sourceRide = rideLeg(source);
  sourceRide.alternatives = [
    {
      startTime: "2026-08-09T09:00:00Z",
      endTime: "2026-08-09T09:40:00Z",
      routeShortName: "RE1",
      tripId: "re1",
      accessSeconds: 240,
      legs: [sourceRide],
      replaces: { fromLegIndex: 0, toLegIndex: 2 },
    },
  ];
  const result = build({ itinerary: source });
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  const ride = (
    result.startPackage.itinerary as {
      legs: Array<{ alternatives?: Array<Record<string, unknown>> }>;
    }
  ).legs[1];
  const alternative = ride?.alternatives?.[0];
  assert.isDefined(alternative);
  expect(alternative).toMatchObject({ routeShortName: "RE1", tripId: "re1", accessSeconds: 240 });
  expect(alternative).not.toHaveProperty("legs");
  expect(alternative).not.toHaveProperty("replaces");
});
