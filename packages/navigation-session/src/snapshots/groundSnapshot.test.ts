import {
  type GroundMobileSession,
  groundFullSnapshotSchema,
  groundProgressSnapshotSchema,
  nativeSnapshotWireSchema,
} from "@openmapx/core/navigation";
import { describe, expect, it } from "vitest";
import { groundSessionFixture, groundSettingsFixture } from "../testing/groundFixture";
import { groundFullSnapshot, groundProgressSnapshot } from "./groundSnapshot";

function session(overrides: Partial<GroundMobileSession> = {}): GroundMobileSession {
  return groundSessionFixture({
    status: "active",
    revision: 4,
    lastAcceptedFix: {
      coords: [8.6812345, 50.1109876],
      accuracy: 4,
      timestampMs: 1_700_000_100_000,
    },
    ...overrides,
  });
}

describe("groundFullSnapshot", () => {
  it("returns the planned destination on full snapshots only", () => {
    const s = session();
    const journey = {
      version: 2 as const,
      mode: "driving" as const,
      waypoints: [
        { lng: 7, lat: 50 },
        { lng: 8, lat: 51, label: "Museum", place: { placeId: "osm:node/9" } },
      ],
    };
    s.payload.startPackage.journey = journey;
    s.payload.startPackage.parkingLeg = true;
    const snapshot = groundFullSnapshot(s);
    expect(groundFullSnapshotSchema.parse(snapshot).journey).toEqual(journey);
    expect(snapshot.parkingLeg).toBe(true);
    expect(groundProgressSnapshot(s)).not.toHaveProperty("journey");
  });

  it("misses no live data on a track, for which none is asked", () => {
    const offline = session({ connectivity: "offline" });
    expect(groundProgressSnapshot(offline).liveDataUnavailable).toBe(true);
    offline.payload.startPackage.followsTrack = true;
    const snapshot = groundFullSnapshotSchema.parse(groundFullSnapshot(offline));
    expect(snapshot).toMatchObject({ followsTrack: true, liveDataUnavailable: false });
  });

  it("carries the identity and route a page needs to start rendering", () => {
    const snapshot = groundFullSnapshot(session());

    expect(snapshot.type).toBe("full");
    expect(snapshot.sessionId).toBe("session-1");
    expect(snapshot.revision).toBe(4);
    expect(snapshot.kind).toBe("ground");
    expect(snapshot.mode).toBe("driving");
    expect(snapshot.route).toBeTruthy();
    expect(snapshot.routeId).toBe("session-1:route:1");
    expect(snapshot.routeSelectionIntent).toBe("automatic");

    expect(snapshot).toMatchObject({
      weakGps: false,
      offRoute: false,
      coasting: false,
      currentSpeedLimit: null,
      connectivity: "online",
    });
  });

  it("shows how the search for a new route goes, but not what the session keeps for it", () => {
    const s = session({ units: "imperial" });
    s.payload.reroute = {
      status: "failed",
      attempts: 2,
      requestId: "r1",
      requestedAtMs: 1_700_000_100_000,
      lastFailureCode: "network",
      nextAttemptAtMs: 1_700_000_110_000,
    };
    const snapshot = groundFullSnapshot(s);
    expect(snapshot.units).toBe("imperial");
    expect(snapshot.reroute).toEqual({
      status: "failed",
      lastFailureCode: "network",
      nextAttemptAtMs: 1_700_000_110_000,
    });
  });

  it.each([
    [13.4, { mps: 13.4, atMs: 1_700_000_100_000 }],
    [0, { mps: 0, atMs: 1_700_000_100_000 }],
    [-1, null],
    [null, null],
    [undefined, null],
  ])("says what the receiver measured when it reports the speed %s", (speed, measuredSpeed) => {
    const lastAcceptedFix = {
      coords: [8.68, 50.11] as [number, number],
      accuracy: 4,
      timestampMs: 1_700_000_100_000,
      speed,
    };
    expect(groundProgressSnapshot(session({ lastAcceptedFix })).measuredSpeed).toEqual(
      measuredSpeed,
    );
  });

  it("never carries the raw last fix", () => {
    const snapshot = groundFullSnapshot(session());
    const serialised = JSON.stringify(snapshot);

    expect(serialised).not.toContain("8.6812345");
    expect(serialised).not.toContain("50.1109876");
    expect(serialised).not.toContain("lastAcceptedFix");
  });

  it("never carries destination waypoints or routing options", () => {
    const snapshot = groundFullSnapshot(session()) as unknown as Record<string, unknown>;

    expect(snapshot.destinationWaypoints).toBeUndefined();
    expect(snapshot.routeOptions).toBeUndefined();
    expect(JSON.stringify(snapshot)).not.toContain("destinationWaypoints");
  });

  it("never carries engine internals the UI cannot use", () => {
    const serialised = JSON.stringify(groundFullSnapshot(session()));

    for (const internal of [
      "tickState",
      "offRouteScore",
      "spokenCues",
      "cueLedger",
      "committedStepIndex",
    ]) {
      expect(serialised).not.toContain(internal);
    }
  });

  it("keeps the route the same object while the trip follows it", () => {
    const current = session();
    const moved = { ...current, revision: 5, payload: { ...current.payload, weakGps: true } };

    expect(groundFullSnapshot(moved).route).toBe(groundFullSnapshot(current).route);
  });

  it("tells the page what lies ahead, but no camera it must not warn of", () => {
    const s = session();
    s.payload.startPackage = {
      ...s.payload.startPackage,
      settings: groundSettingsFixture({ incidentAlerts: true }),
      signalsAlong: [120],
      signalSpans: [{ from: 0, to: 1_200 }],
      routeCountries: [{ fromMeters: 0, toMeters: 1_200, countryCode: "DE" }],
      approachWayIds: { 1: 42 },
      landmarkReferences: [{ stepIndex: 1, category: "fuel" }],
      timing: { fromMeters: 0, remaining: [[0, 400]] },
      hazards: {
        incidents: [
          { id: "i1", type: "traffic_incident", coord: [8.685, 50.115], alongMeters: 600 },
        ],
        incidentsComplete: true,
        incidentsMissing: false,
        alerts: [{ id: "c1", type: "speed_camera", coord: [8.685, 50.115], alongMeters: 700 }],
      },
    };
    const snapshot = groundFullSnapshot(s);

    expect(groundFullSnapshotSchema.parse(snapshot)).toMatchObject({
      signalsAlong: [120],
      routeCountries: [{ countryCode: "DE" }],
      approachWayIds: { 1: 42 },
      namesLandmarks: true,
      timing: { remaining: [[0, 400]] },
      hazards: { incidents: [{ id: "i1" }] },
    });
    expect(JSON.stringify(snapshot)).not.toContain("c1");
  });

  it("tells how many stops there are to go, but not where the trip began", () => {
    const s = session();
    const stops = (waypoints: Array<[number, number]>) => {
      s.payload.startPackage.destinationWaypoints = waypoints;
      return groundFullSnapshot(s).stopCount;
    };
    expect(
      stops([
        [8.68, 50.11],
        [8.685, 50.115],
        [8.69, 50.12],
      ]),
    ).toBe(2);
    expect(stops([[8.69, 50.12]])).toBe(1);
  });

  it("offers a faster route without the trip behind it", () => {
    const s = session();
    const { startPackage } = s.payload;
    const offer = { offerId: "o1", startPackage, savedSeconds: 420, divergesAtMeters: 900 };
    s.payload.startPackage = { ...startPackage, offer };

    expect(groundFullSnapshotSchema.parse(groundFullSnapshot(s)).offer).toEqual({
      offerId: "o1",
      route: startPackage.route,
      savedSeconds: 420,
    });
  });

  it("leaves out alternatives that one message cannot carry beside the offered route", () => {
    const s = session();
    const { startPackage } = s.payload;
    const { route } = startPackage;
    const long = { ...route, geometry: new Array(25_000).fill([8, 50]) as typeof route.geometry };
    const trip = { ...startPackage, route: long, alternatives: [long] };
    s.payload.startPackage = trip;
    expect(groundFullSnapshot(s).alternatives).toHaveLength(1);

    const offer = {
      offerId: "o1",
      startPackage: trip,
      savedSeconds: 420,
      divergesAtMeters: 900,
    };
    s.payload.startPackage = { ...trip, offer };
    expect(groundFullSnapshot(s)).toMatchObject({ alternatives: [], offer: { offerId: "o1" } });
    // No message carries it to a page that runs the trip itself.
    expect(groundFullSnapshot(s, true).alternatives).toHaveLength(1);
  });

  it.each([
    [{ connectivity: "offline" as const }, {}],
    [{}, { referencesFailed: true }],
  ])("says when live data is missing", (overrides, payload) => {
    const s = session(overrides);
    expect(groundProgressSnapshot(s).liveDataUnavailable).toBe(s.connectivity === "offline");
    expect(
      groundProgressSnapshot({ ...s, payload: { ...s.payload, ...payload } }).liveDataUnavailable,
    ).toBe(true);
  });
});

describe("groundProgressSnapshot", () => {
  it("carries the identity a consumer needs to apply it safely", () => {
    const snapshot = groundProgressSnapshot(session());

    expect(snapshot.type).toBe("progress");
    expect(snapshot.sessionId).toBe("session-1");
    expect(snapshot.revision).toBe(4);
    expect(snapshot.routeId).toBe("session-1:route:1");
  });

  it("carries only the values that change while moving", () => {
    const snapshot = groundProgressSnapshot(session()) as unknown as Record<string, unknown>;

    expect(Object.keys(snapshot).sort()).toEqual([
      "activeAlert",
      "coasting",
      "connectivity",
      "currentSpeedLimit",
      "kind",
      "liveDataUnavailable",
      "measuredSpeed",
      "offRoute",
      "progress",
      "reroute",
      "revision",
      "routeId",
      "sessionId",
      "status",
      "type",
      "weakGps",
    ]);
  });

  it("never carries the raw last fix", () => {
    const serialised = JSON.stringify(groundProgressSnapshot(session()));

    expect(serialised).not.toContain("8.6812345");
  });
});

it("shows the link of a shared trip, never the key that writes its progress", () => {
  const shared = session({
    sharing: { publishKey: "publish-key", token: "link-token", ownerId: "me", askedAtMs: 1 },
  });
  for (const snapshot of [groundFullSnapshot(shared), groundProgressSnapshot(shared)]) {
    expect(snapshot.sharing).toEqual({ token: "link-token", ownerId: "me" });
    expect(JSON.stringify(snapshot)).not.toContain("publish-key");
  }
});

describe("the shared snapshot contract", () => {
  it("produces exactly the shared shapes, with nothing extra", () => {
    const moving = session();
    moving.payload.progress = { alongMeters: 120, speedMps: 12 } as never;
    moving.payload.currentSpeedLimit = 50;
    if (moving.lastAcceptedFix) moving.lastAcceptedFix.speed = 12;

    expect(groundFullSnapshotSchema.safeParse(groundFullSnapshot(moving)).success).toBe(true);
    expect(groundProgressSnapshotSchema.safeParse(groundProgressSnapshot(moving)).success).toBe(
      true,
    );
  });

  it("is accepted by the page", () => {
    for (const snapshot of [groundFullSnapshot(session()), groundProgressSnapshot(session())]) {
      expect(nativeSnapshotWireSchema.safeParse(snapshot).success).toBe(true);
    }
  });
});
