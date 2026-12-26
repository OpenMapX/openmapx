import type { GroundMobileSession, LngLat, RouteOffer } from "@openmapx/core/navigation";
import { describe, expect, it } from "vitest";
import type { RouteCheckOutcome } from "./GroundRouteCheckService";
import {
  applyRouteCheck,
  askForRouteCheck,
  offerAcceptAtMs,
  offerDue,
  withoutOffer,
  withTraffic,
} from "./groundRouteCheck";
import {
  type DriveOptions,
  drivingAt,
  pointAt,
  roadGeometry,
  routeAlong,
  routeIdOf,
} from "./testing/straightRoad";

const NOW = 1_700_001_000_000;
const OFFERS = { fasterRoutes: true };

/** Leaves the road 10 km ahead of the start and saves a third of the way's time. */
const BYPASS = routeAlong(
  [...roadGeometry(0, 10_000), pointAt(20_000, 5_000), pointAt(100_000)],
  95_000,
  3_300,
);

function offerOf(session: GroundMobileSession): RouteOffer {
  const { startPackage } = session.payload;
  return { offerId: "o1", startPackage, savedSeconds: 600, offeredAtMs: NOW };
}

describe("askForRouteCheck", () => {
  const asks = (session: GroundMobileSession, nowMs = NOW) =>
    askForRouteCheck(session, nowMs).effects.length > 0;

  it("asks every five minutes, whoever may have an answer", () => {
    const { session, effects } = askForRouteCheck(drivingAt(0, { settings: OFFERS }), NOW);
    expect(effects).toEqual([{ kind: "request-route-check", requestId: routeIdOf(session) }]);
    expect(asks(session, NOW + 299_000)).toBe(false);
    expect(asks(session, NOW + 300_000)).toBe(true);
  });

  it("asks for a driver who wants no offers only where the router knows the traffic", () => {
    expect(asks(drivingAt(0))).toBe(false);
    expect(asks(drivingAt(0, { payload: { trafficKnown: true } }))).toBe(true);
    const timed = drivingAt(0);
    timed.payload.startPackage.route.baselineDuration = 4_000;
    expect(asks(timed)).toBe(true);
    // Its router was asked since, and has none after all.
    timed.payload.trafficKnown = false;
    expect(asks(timed)).toBe(false);
  });

  it.each<[string, DriveOptions]>([
    ["off the route", { payload: { offRoute: true } }],
    ["without a position", { payload: { progress: null } }],
    ["on an estimated position", { payload: { coasting: true } }],
    ["on a poor position", { payload: { weakGps: true } }],
    ["on foot", { guided: { mode: "walking" } }],
    ["after declining an offer", { payload: { offersDeclined: true } }],
  ])("asks nothing %s", (_label, options) => {
    expect(asks(drivingAt(0, { settings: OFFERS, ...options }))).toBe(false);
  });

  it("asks nothing while offline", () => {
    const session = drivingAt(0, { settings: OFFERS });
    expect(asks({ ...session, connectivity: "offline" })).toBe(false);
  });
});

describe("applyRouteCheck", () => {
  type Answer = Extract<RouteCheckOutcome, { ok: true }>;

  function apply(session: GroundMobileSession, answer: Partial<Answer> = {}, visible = true) {
    const mutation = applyRouteCheck(
      session,
      {
        ok: true,
        requestId: routeIdOf(session),
        sessionId: session.sessionId,
        fromMeters: 0,
        remainingSeconds: 5_000,
        trafficKnown: true,
        divergent: [{ route: BYPASS as never, divergenceMeters: 10_000 }],
        answer: { routes: [BYPASS] } as never,
        waypoints: [pointAt(0), pointAt(100_000)],
        ...answer,
      },
      NOW,
      visible,
    );
    if (!mutation) return null;
    if (mutation.session.kind !== "ground") throw new Error("not a road trip");
    return { payload: mutation.session.payload, effects: mutation.effects ?? [] };
  }

  it("brings the arrival in line with the traffic", () => {
    const session = drivingAt(50_000);
    const before = session.payload.progress as { etaEpochMs: number };
    const applied = apply(session, {
      timing: {
        fromMeters: 0,
        remaining: [
          [0, 7_000],
          [1, 0],
        ],
      },
      divergent: [],
    });
    expect(applied?.payload.trafficKnown).toBe(true);
    expect(applied?.payload.progress?.durationRemaining).toBeCloseTo(3_500);
    expect(applied?.payload.progress?.etaEpochMs).toBeCloseTo(before.etaEpochMs + 1_000_000, 0);
    // The next position is told by the same times.
    const { startPackage } = applied?.payload ?? session.payload;
    expect(withTraffic({ ...session.payload, startPackage }).progress).toMatchObject(
      applied?.payload.progress ?? {},
    );
  });

  it("offers a clearly faster route, and says so once", () => {
    const session = drivingAt(0, { settings: OFFERS });
    const first = apply(session);
    expect(first?.payload.startPackage.offer).toMatchObject({
      savedSeconds: 1_700,
      offeredAtMs: NOW,
      startPackage: { route: { duration: 3_300 }, mode: "driving" },
    });
    expect(first?.effects).toEqual([
      expect.objectContaining({ kind: "speak", wait: true }),
      { kind: "publish-snapshot", immediate: true },
    ]);

    const again = apply({ ...session, payload: first?.payload ?? session.payload });
    expect(again?.payload.startPackage.offer?.offerId).toBe(
      first?.payload.startPackage.offer?.offerId,
    );
    expect(again?.effects).toEqual([{ kind: "publish-snapshot", immediate: true }]);
  });

  it("withdraws an offer that the traffic has overtaken", () => {
    const session = drivingAt(0, { settings: OFFERS });
    session.payload.startPackage.offer = offerOf(session);
    expect(apply(session, { divergent: [] })?.payload.startPackage).not.toHaveProperty("offer");
  });

  it("offers nothing that nobody sees, asked for or has time to follow", () => {
    const wanted = drivingAt(0, { settings: OFFERS });
    const offered = (applied: ReturnType<typeof apply>) => applied?.payload.startPackage.offer;
    expect(offered(apply(wanted, {}, false))).toBeUndefined();
    expect(offered(apply(drivingAt(0)))).toBeUndefined();
    expect(offered(apply(drivingAt(9_900, { settings: OFFERS })))).toBeUndefined();
  });

  it("offers no route that is too large to be shown beside the one being followed", () => {
    const session = drivingAt(0, { settings: OFFERS });
    const long = (geometry: LngLat[]) => ({
      ...BYPASS,
      geometry: geometry.flatMap((point) => new Array<LngLat>(200).fill(point)),
    });
    session.payload.startPackage.route = long(roadGeometry(0, 100_000)) as never;
    const route = long(roadGeometry(0, 100_000));
    const applied = apply(session, {
      divergent: [{ route: route as never, divergenceMeters: 10_000 }],
      answer: { routes: [route] } as never,
    });
    expect(applied?.payload.startPackage.offer).toBeUndefined();
  });

  it("drops an answer for another route, another trip, or a driver who left the route", () => {
    const session = drivingAt(0);
    expect(apply(session, { requestId: "another" })).toBeNull();
    expect(apply(session, { sessionId: "another" })).toBeNull();
    expect(apply(drivingAt(0, { payload: { offRoute: true } }))).toBeNull();
  });
});

describe("an offer that nobody answers", () => {
  const offered = (settings = {}, intent: "automatic" | "userSelected" = "automatic") => {
    const session = drivingAt(0, { settings: { ...OFFERS, ...settings } });
    session.payload.startPackage.offer = offerOf(session);
    session.payload.startPackage.routeSelectionIntent = intent;
    return session;
  };
  const AUTO = { autoSwitchFasterRoutes: true };

  it("waits, unless the driver lets the trip switch by itself", () => {
    expect(offerAcceptAtMs(offered().payload)).toBeNull();
    expect(offerDue(offered().payload, NOW + 60_000, true)).toBeNull();
    expect(offerAcceptAtMs(offered(AUTO).payload)).toBe(NOW + 10_000);
    expect(offerDue(offered(AUTO).payload, NOW + 9_999, true)).toBeNull();
    expect(offerDue(offered(AUTO).payload, NOW + 10_000, true)).toBe("accept");
  });

  it("never replaces a route the driver chose", () => {
    expect(offerAcceptAtMs(offered(AUTO, "userSelected").payload)).toBeNull();
  });

  it("is withdrawn when it cannot be seen, or when its moment was slept through", () => {
    expect(offerDue(offered().payload, NOW, false)).toBe("withdraw");
    expect(offerDue(offered(AUTO).payload, NOW + 60_000, true)).toBe("withdraw");
    expect(offerDue(withoutOffer(offered()).payload, NOW, false)).toBeNull();
  });
});
