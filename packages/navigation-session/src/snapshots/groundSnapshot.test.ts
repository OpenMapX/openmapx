import {
  type GroundMobileSession,
  groundFullSnapshotSchema,
  groundProgressSnapshotSchema,
  NATIVE_SNAPSHOT_VERSION,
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

  it("carries the identity and route a page needs to start rendering", () => {
    const snapshot = groundFullSnapshot(session());

    expect(snapshot.version).toBe(NATIVE_SNAPSHOT_VERSION);
    expect(snapshot.type).toBe("full");
    expect(snapshot.sessionId).toBe("session-1");
    expect(snapshot.revision).toBe(4);
    expect(snapshot.kind).toBe("ground");
    expect(snapshot.mode).toBe("driving");
    expect(snapshot.route).toBeTruthy();
    expect(snapshot.routeFingerprint).toEqual(expect.any(String));
    expect(snapshot.routeSelectionIntent).toBe("automatic");

    expect(snapshot).toMatchObject({
      weakGps: false,
      offRoute: false,
      coasting: false,
      currentSpeedLimit: null,
      locale: "en",
      units: "metric",
      connectivity: "online",
      permissionMode: "background",
    });
    expect(snapshot.settings).toBeTruthy();
    expect(snapshot.reroute).toBeTruthy();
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
        incidentStatus: "fresh",
        incidentRevision: 2,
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
      hazards: { incidents: [{ id: "i1" }], incidentStatus: "fresh", incidentRevision: 2 },
    });
    expect(JSON.stringify(snapshot)).not.toContain("c1");
  });

  it("offers a faster route without the trip behind it, and says when it is taken", () => {
    const s = session();
    const { startPackage } = s.payload;
    const settings = groundSettingsFixture({ fasterRoutes: true, autoSwitchFasterRoutes: true });
    const offer = { offerId: "o1", startPackage, savedSeconds: 420, offeredAtMs: 1_000 };
    s.payload.startPackage = { ...startPackage, settings, offer };

    expect(groundFullSnapshotSchema.parse(groundFullSnapshot(s)).offer).toEqual({
      offerId: "o1",
      route: startPackage.route,
      savedSeconds: 420,
      acceptAtMs: 11_000,
    });
    s.payload.startPackage.routeSelectionIntent = "userSelected";
    expect(groundFullSnapshot(s).offer).not.toHaveProperty("acceptAtMs");
  });

  it("leaves out alternatives that one message cannot carry beside the offered route", () => {
    const s = session();
    const { startPackage } = s.payload;
    const { route } = startPackage;
    const long = { ...route, geometry: new Array(25_000).fill([8, 50]) as typeof route.geometry };
    const trip = { ...startPackage, route: long, alternatives: [long] };
    s.payload.startPackage = trip;
    expect(groundFullSnapshot(s).alternatives).toHaveLength(1);

    const offer = { offerId: "o1", startPackage: trip, savedSeconds: 420, offeredAtMs: 1_000 };
    s.payload.startPackage = { ...trip, offer };
    expect(groundFullSnapshot(s)).toMatchObject({ alternatives: [], offer: { offerId: "o1" } });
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
    expect(snapshot.routeFingerprint).toEqual(expect.any(String));
  });

  it("carries only the values that change while moving", () => {
    const snapshot = groundProgressSnapshot(session()) as unknown as Record<string, unknown>;

    expect(Object.keys(snapshot).sort()).toEqual([
      "activeAlert",
      "coasting",
      "connectivity",
      "currentSpeedLimit",
      "liveDataUnavailable",
      "offRoute",
      "progress",
      "reroute",
      "revision",
      "routeFingerprint",
      "sessionId",
      "status",
      "type",
      "version",
      "weakGps",
    ]);
  });

  it("never carries the raw last fix", () => {
    const serialised = JSON.stringify(groundProgressSnapshot(session()));

    expect(serialised).not.toContain("8.6812345");
  });
});

describe("the shared snapshot contract", () => {
  it("produces exactly the shared shapes, with nothing extra", () => {
    const moving = session();
    moving.payload.progress = { alongMeters: 120, speedMps: 12 } as never;
    moving.payload.currentSpeedLimit = 50;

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
