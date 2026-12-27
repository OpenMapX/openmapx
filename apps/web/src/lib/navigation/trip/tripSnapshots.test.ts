import { useNavigationStore } from "@openmapx/core";
import { nativeSnapshotWireSchema } from "@openmapx/core/navigation";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { endTrip, type ShownSnapshot, showTrip, tripProgressOf } from "./tripSnapshots";

const route = { distance: 100, geometry: [[8.68, 50.11]] };

const full = (overrides: Record<string, unknown> = {}) => ({
  type: "full",
  kind: "ground",
  sessionId: "s1",
  revision: 4,
  routeId: "route-a",
  route,
  status: "active",
  progress: { alongMeters: 100 },
  offRoute: false,
  ...overrides,
});

const progress = (overrides: Record<string, unknown> = {}) => ({
  type: "progress",
  kind: "ground",
  sessionId: "s1",
  revision: 5,
  routeId: "route-a",
  status: "active",
  progress: { alongMeters: 200 },
  offRoute: false,
  ...overrides,
});

const transitFull = (overrides: Record<string, unknown> = {}) =>
  full({
    kind: "transit",
    routeId: undefined,
    route: undefined,
    progress: undefined,
    itineraryFingerprint: "itinerary-a",
    itinerary: { legs: [] },
    ...overrides,
  });

const transitProgress = (overrides: Record<string, unknown> = {}) =>
  progress({
    kind: "transit",
    routeId: undefined,
    progress: undefined,
    itineraryFingerprint: "itinerary-a",
    ...overrides,
  });

const behind = vi.fn();
/** Receives a snapshot as the page does: checked by the wire schema, then shown. */
const receive = (raw: unknown) => showTrip(nativeSnapshotWireSchema.parse(raw), behind);
const shown = () => useNavigationStore.getState();

beforeEach(() => {
  useNavigationStore.getState().clearTrip();
  behind.mockClear();
});

describe("what a snapshot is about", () => {
  const planOf = (raw: unknown) =>
    tripProgressOf(nativeSnapshotWireSchema.parse(raw) as ShownSnapshot).planId;

  it("is told by the id of a route or the fingerprint of an itinerary", () => {
    expect([full(), progress()].map(planOf)).toEqual(["route-a", "route-a"]);
    expect([transitFull(), transitProgress()].map(planOf)).toEqual(["itinerary-a", "itinerary-a"]);
  });

  it.each([
    { label: "nothing", value: undefined },
    { label: "a string", value: "snapshot" },
    { label: "an unknown type", value: full({ type: "guess" }) },
    { label: "no session", value: full({ sessionId: "" }) },
    { label: "a non-numeric revision", value: full({ revision: "4" }) },
    { label: "no route id", value: full({ routeId: "" }) },
  ])("is never asked of $label: the schema refuses it", ({ value }) => {
    expect(nativeSnapshotWireSchema.safeParse(value).success).toBe(false);
  });
});

describe("showing a trip", () => {
  it("shows the whole trip, then how it moves on", () => {
    receive(full({ alternatives: [{ ...route, distance: 120 }] }));
    expect(shown()).toMatchObject({
      kind: "ground",
      status: "navigating",
      routes: [{ distance: 100 }, { distance: 120 }],
      progress: { alongMeters: 100 },
    });

    receive(progress());
    expect(shown()).toMatchObject({ tripRevision: 5, progress: { alongMeters: 200 } });
    expect(behind).not.toHaveBeenCalled();
  });

  it("takes only the position from news of the way", () => {
    receive(full());
    receive(progress({ route: { geometry: [] }, alternatives: [route] }));
    expect(shown()).toMatchObject({ route, routes: [route] });
  });

  it("asks for the whole trip when the page has missed something", () => {
    receive(progress());
    expect(behind).toHaveBeenCalledTimes(1);

    receive(full());
    receive(progress({ routeId: "route-b" }));
    expect(behind).toHaveBeenCalledTimes(2);
    expect(shown().progress).toMatchObject({ alongMeters: 100 });
  });

  it("ends with the empty answer and with its own end, not with that of another", () => {
    receive(full());
    receive({});
    expect(shown().tripSessionId).toBeNull();

    receive(full());
    endTrip("s0");
    expect(shown().tripSessionId).toBe("s1");
    endTrip("s1");
    expect(shown().tripSessionId).toBeNull();
  });

  it.each([
    ["active", "navigating"],
    ["arrived", "arrived"],
    ["stopped", "idle"],
    ["expired", "idle"],
    ["error", "idle"],
  ])("shows the state %s as %s", (status, expected) => {
    receive(full({ status }));
    expect(shown().status).toBe(expected);
  });

  it("does not take an unknown connection for a reading", () => {
    receive(full({ connectivity: "offline" }));
    receive(progress({ connectivity: "unknown" }));
    expect(shown().connectivity).toBe("offline");
  });
});

describe("a shared trip", () => {
  it.each([
    ["on the road", full, progress],
    ["by public transport", transitFull, transitProgress],
  ])("%s shows its link until the session says that there is none", (_how, whole, moved) => {
    const sharing = { token: "link", ownerId: "me" };
    receive(whole({ sharing }));
    expect(shown().sharing).toEqual(sharing);
    receive(moved({ sharing }));
    expect(shown().sharing).toEqual(sharing);
    receive(moved({ revision: 6 }));
    expect(shown().sharing).toBeNull();
  });
});

describe("what is known about the route", () => {
  it("hands over the hazards, the offer and the timing", () => {
    const offer = { offerId: "o1", route: { ...route, distance: 90 }, savedSeconds: 120 };
    receive(
      full({
        hazards: { incidents: [{ id: "i1" }] },
        offer,
        signalsAlong: [40],
        namesLandmarks: true,
      }),
    );
    expect(shown()).toMatchObject({
      routeIncidents: [{ id: "i1" }],
      routeOffer: offer,
      signalsAlong: [40],
      namesLandmarks: true,
    });
  });

  it("knows how many stops are ahead, whatever the legs say", () => {
    receive(full({ stopCount: 2, route: { ...route, legs: [] } }));
    expect(shown().stopCount).toBe(2);
  });

  it("shows no alert of a type it does not know", () => {
    const alert = { id: "a", distanceMeters: 300, warn: true };
    receive(full({ activeAlert: { ...alert, type: "speed_camera" } }));
    expect(shown().activeAlert).toMatchObject({ type: "speed_camera" });
    receive(progress({ activeAlert: { ...alert, type: "falling_rocks" } }));
    expect(shown().activeAlert).toBeNull();
  });
});

describe("a reroute", () => {
  const during = (reroute: Record<string, unknown>, connectivity = "online") => {
    useNavigationStore.getState().clearTrip();
    receive(full());
    receive(progress({ offRoute: true, connectivity, reroute }));
    return shown();
  };

  it("says that a new route is being calculated", () => {
    expect(during({ status: "in-flight" })).toMatchObject({
      status: "rerouting",
      rerouteUnavailable: false,
    });
    expect(during({ status: "idle" }).status).toBe("navigating");
  });

  it("reports each failure once", () => {
    const failure = { status: "pending", lastFailureCode: "no-route" };
    expect(during({ ...failure, nextAttemptAtMs: 5_000 })).toMatchObject({
      status: "navigating",
      rerouteFailedNonce: 5_000,
    });
    receive(progress({ revision: 6, reroute: { ...failure, nextAttemptAtMs: 15_000 } }));
    expect(shown().rerouteFailedNonce).toBe(15_000);
    receive(progress({ revision: 7, reroute: { status: "in-flight" } }));
    expect(shown().rerouteFailedNonce).toBe(15_000);
  });

  it("says that rerouting waits for a connection only while offline", () => {
    const waiting = { status: "unavailable" };
    expect(during(waiting, "offline").rerouteUnavailable).toBe(true);
    expect(during(waiting).rerouteUnavailable).toBe(false);
  });
});

describe("a public transport trip", () => {
  const walking = {
    currentLegIndex: 0,
    currentWalkStepIndex: 0,
    distanceToNextStepMeters: 100,
    position: [8, 50],
    phase: "walking",
    fractionAlongLeg: 0,
    deviationMeters: 0,
    arrived: false,
  };

  it("shows the leg and phase and keeps the last known ones", () => {
    receive(transitFull({ transitProgress: walking }));
    expect(shown().transitProgress).toEqual(walking);

    const next = { ...walking, currentWalkStepIndex: 1, distanceToNextStepMeters: 70 };
    receive(
      transitProgress({
        transitProgress: next,
        itinerary: { legs: ["must not replace the trip"] },
        liveStatus: { refresh: "stale", itineraryLive: true },
      }),
    );
    expect(shown()).toMatchObject({
      transitProgress: next,
      liveDataUnavailable: true,
      itineraryLive: true,
      itinerary: { legs: [] },
    });

    receive(transitProgress({ revision: 6, transitProgress: null }));
    expect(shown().transitProgress).toEqual(next);
    expect(behind).not.toHaveBeenCalled();
  });

  it("never goes back to an older timetable that arrives late", () => {
    const at = (revision: number, startTime: string) =>
      receive(transitFull({ revision, itinerary: { legs: [{ startTime }] } }));
    at(8, "2026-11-06T08:45:00Z");
    at(7, "2026-11-06T08:44:00Z");
    expect(shown().itinerary?.legs[0]?.startTime).toBe("2026-11-06T08:45:00Z");
    at(9, "2026-11-06T08:46:00Z");
    expect(shown().itinerary?.legs[0]?.startTime).toBe("2026-11-06T08:46:00Z");
  });
});
