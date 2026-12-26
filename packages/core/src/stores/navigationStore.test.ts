import type { TripItinerary } from "@openmapx/mobility-core/transit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TransitProgress } from "../navigation/transitProgress";
import type { NavProgress } from "../navigation/types";
import { configureStorage, type StorageAdapter } from "../platform/storage";
import type { Route } from "../types/routing";
import { type TripProgress, type TripSnapshot, useNavigationStore } from "./navigationStore";

function makeMemoryStorage(): StorageAdapter {
  const map = new Map<string, string>();
  return {
    getString: (key) => map.get(key) ?? null,
    setString: (key, value) => {
      map.set(key, value);
    },
    remove: (key) => {
      map.delete(key);
    },
  };
}

const NOW = "2026-09-12T12:00:00Z";

const itinerary = {
  duration: 1800,
  startTime: "2026-06-01T10:00:00Z",
  endTime: "2026-06-01T10:30:00Z",
  transfers: 1,
  walkDistance: 200,
  legs: [],
} as TripItinerary;

const routeOf = (distance: number) =>
  ({
    distance,
    duration: 10,
    geometry: [[0, 0]],
    legs: [],
    mode: "driving",
    steps: [],
  }) as unknown as Route;

const route = routeOf(100);

const alongMeters = (value: number) => ({ alongMeters: value }) as unknown as NavProgress;

const snapshot = (overrides: Partial<TripSnapshot> = {}): TripSnapshot => ({
  sessionId: "trip",
  revision: 4,
  fingerprint: "route-a",
  kind: "ground",
  status: "navigating",
  mode: "driving",
  route,
  routes: [route],
  progress: alongMeters(100),
  currentSpeedLimit: 50,
  ...overrides,
});

const moved = (overrides: Partial<TripProgress> = {}): TripProgress => ({
  sessionId: "trip",
  revision: 5,
  fingerprint: "route-a",
  progress: alongMeters(200),
  ...overrides,
});

const assessedUntil = (validUntil: string) => ({
  availability: "current" as const,
  evaluatedAt: NOW,
  validUntil,
  reasons: [],
});

const store = () => useNavigationStore.getState();

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(NOW) });
  store().clearTrip();
});
afterEach(() => {
  store().clearTrip();
  store().setConnectivity("online");
  vi.useRealTimers();
});

describe("a snapshot of the whole trip", () => {
  it("fills in what the navigation screens read", () => {
    expect(store().applyTripSnapshot(snapshot())).toBe("applied");
    expect(store()).toMatchObject({
      tripSessionId: "trip",
      tripRevision: 4,
      kind: "ground",
      status: "navigating",
      progress: { alongMeters: 100 },
      currentSpeedLimit: 50,
    });
    expect(store().route).toBe(route);
  });

  it("shows a public transport trip", () => {
    store().applyTripSnapshot({
      sessionId: "trip",
      revision: 1,
      fingerprint: "itinerary-a",
      kind: "transit",
      status: "navigating",
      itinerary,
      transitProgress: { legIndex: 1 } as unknown as TransitProgress,
    });
    expect(store()).toMatchObject({
      kind: "transit",
      route: null,
      transitProgress: { legIndex: 1 },
    });
    expect(store().itinerary).toBe(itinerary);
  });

  it("forgets what it leaves out", () => {
    store().applyTripSnapshot(
      snapshot({ signalsAlong: [10], offRoute: true, routeOffer: { offerId: "o" } as never }),
    );
    store().applyTripSnapshot(
      snapshot({ revision: 5, fingerprint: "route-b", currentSpeedLimit: undefined }),
    );
    expect(store()).toMatchObject({ signalsAlong: null, offRoute: false, routeOffer: null });
  });

  it("is ignored when a newer one of the same trip is shown", () => {
    store().applyTripSnapshot(snapshot());
    expect(store().applyTripSnapshot(snapshot({ revision: 3, status: "rerouting" }))).toBe("stale");
    expect(store()).toMatchObject({ tripRevision: 4, status: "navigating" });
  });

  it("replaces another trip whatever its revision", () => {
    store().applyTripSnapshot(snapshot());
    expect(store().applyTripSnapshot(snapshot({ sessionId: "next", revision: 1 }))).toBe("applied");
    expect(store()).toMatchObject({ tripSessionId: "next", tripRevision: 1 });
  });

  it("keeps the camera the driver chose for as long as the trip goes on", () => {
    store().applyTripSnapshot(snapshot());
    store().setCameraMode("free");
    store().applyTripSnapshot(snapshot({ revision: 6, fingerprint: "route-b" }));
    expect(store().cameraMode).toBe("free");

    store().applyTripSnapshot(snapshot({ sessionId: "next" }));
    expect(store().cameraMode).toBe("follow");
  });

  it("keeps the route objects shown while they are the same roads", () => {
    const alternative = routeOf(120);
    store().applyTripSnapshot(snapshot({ routes: [route, alternative] }));
    const { routes } = store();

    const copies = structuredClone([route, alternative]);
    store().applyTripSnapshot(snapshot({ revision: 5, route: copies[0], routes: copies }));
    expect(store().route).toBe(route);
    expect(store().routes).toBe(routes);

    const other = routeOf(140);
    store().applyTripSnapshot(
      snapshot({ revision: 6, route: copies[0], routes: [copies[0] as Route, other] }),
    );
    expect(store().route).toBe(route);
    expect(store().routes).toEqual([route, other]);
  });

  it("brings what has been learned about the route shown", () => {
    const geometry = Array.from({ length: 3 }, (_, i): [number, number] => [i, 0]);
    const shown = { ...route, geometry };
    store().applyTripSnapshot(snapshot({ route: shown, routes: [shown] }));

    const fieldContributors = { "steps.landmarks": [{ sourceId: "osm", name: "OpenStreetMap" }] };
    const learned = { ...structuredClone(shown), fieldContributors };
    store().applyTripSnapshot(snapshot({ revision: 5, route: learned, routes: [learned] }));
    expect(store().route).toEqual(learned);
    expect(store().routes[0]).toBe(store().route);
    // What is drawn from the line alone need not be drawn again.
    expect(store().route?.geometry).toBe(geometry);
  });

  it("brings the new route objects with another route", () => {
    store().applyTripSnapshot(snapshot());
    const next = routeOf(100);
    store().applyTripSnapshot(
      snapshot({ revision: 5, fingerprint: "route-b", route: next, routes: [next] }),
    );
    expect(store().route).toBe(next);
  });
});

describe("news of where the trip has got to", () => {
  it("moves the trip shown and leaves the route alone", () => {
    store().applyTripSnapshot(snapshot());
    expect(store().applyTripProgress(moved({ status: "rerouting" }))).toBe("applied");
    expect(store()).toMatchObject({
      tripRevision: 5,
      status: "rerouting",
      progress: { alongMeters: 200 },
      currentSpeedLimit: 50,
    });
    expect(store().route).toBe(route);
  });

  it("makes up for what was lost on the way", () => {
    store().applyTripSnapshot(snapshot());
    expect(store().applyTripProgress(moved({ revision: 9 }))).toBe("applied");
    expect(store().tripRevision).toBe(9);
  });

  it.each([4, 2])("is ignored when it is as old as revision %d", (revision) => {
    store().applyTripSnapshot(snapshot());
    expect(store().applyTripProgress(moved({ revision }))).toBe("stale");
    expect(store().progress).toEqual({ alongMeters: 100 });
  });

  it.each([
    ["another trip", { sessionId: "next" }],
    ["another route", { fingerprint: "route-b" }],
  ])("asks for a whole snapshot when it is about %s", (_what, other) => {
    store().applyTripSnapshot(snapshot());
    expect(store().applyTripProgress(moved(other))).toBe("needs-full-snapshot");
    expect(store().progress).toEqual({ alongMeters: 100 });
  });

  it("asks for a whole snapshot while no trip is shown", () => {
    expect(store().applyTripProgress(moved())).toBe("needs-full-snapshot");
  });
});

describe("the assessment of the road conditions", () => {
  const expired = {
    roadConditionImpact: { availability: "expired", reasons: ["evidence_expired"] },
    liveDataUnavailable: true,
  };

  it("expires with its lease, and stays expired as the trip moves on", () => {
    store().applyTripSnapshot(
      snapshot({ roadConditionImpact: assessedUntil("2026-09-12T12:00:01Z") }),
    );
    expect(store()).toMatchObject({
      roadConditionImpact: { availability: "current" },
      liveDataUnavailable: false,
    });
    vi.advanceTimersByTime(1_000);
    expect(store()).toMatchObject(expired);
    store().applyTripProgress(moved({ liveDataUnavailable: false }));
    expect(store()).toMatchObject(expired);
  });

  it("is not shown as current when its lease has run out before it arrives", () => {
    store().applyTripSnapshot(snapshot({ roadConditionImpact: assessedUntil(NOW) }));
    expect(store()).toMatchObject(expired);
  });

  it.each([
    [
      "the route it was made for",
      () => store().applyTripSnapshot(snapshot({ revision: 5, fingerprint: "route-b" })),
    ],
    ["the trip", () => store().clearTrip()],
  ])("goes with %s", (_what, leave) => {
    store().applyTripSnapshot(
      snapshot({ roadConditionImpact: assessedUntil("2026-09-12T12:00:01Z") }),
    );
    leave();
    vi.advanceTimersByTime(5_000);
    expect(store()).toMatchObject({ roadConditionImpact: null, liveDataUnavailable: false });
  });
});

it("forgets the trip but not that the page is offline", () => {
  store().setConnectivity("offline");
  store().applyTripSnapshot(snapshot());
  expect(store().connectivity).toBe("offline");

  store().clearTrip();
  expect(store()).toMatchObject({
    tripSessionId: null,
    status: "idle",
    route: null,
    routes: [],
    connectivity: "offline",
  });
});

describe("preferences", () => {
  beforeEach(() => {
    configureStorage(makeMemoryStorage());
    useNavigationStore.setState({ voiceEnabled: true, keepScreenOn: true });
  });

  it("are kept for the next visit and not changed by a trip", () => {
    store().toggleVoice();
    store().toggleKeepScreenOn();
    expect(store()).toMatchObject({ voiceEnabled: false, keepScreenOn: false });

    useNavigationStore.setState({ voiceEnabled: true, keepScreenOn: true });
    store().hydrate();
    store().applyTripSnapshot(snapshot());
    expect(store()).toMatchObject({ voiceEnabled: false, keepScreenOn: false });
  });

  it("are on when nothing was kept", () => {
    store().hydrate();
    expect(store()).toMatchObject({ voiceEnabled: true, keepScreenOn: true });
  });
});
