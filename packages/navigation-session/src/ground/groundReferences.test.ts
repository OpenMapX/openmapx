import type { GroundMobileSession } from "@openmapx/core/navigation";
import { describe, expect, it } from "vitest";
import { groundSessionFixture } from "../testing/groundFixture";
import type { ReferenceOutcome } from "./GroundReferenceService";
import {
  applyGroundReferences,
  askForNextReferences,
  referenceRequestEffects,
} from "./groundReferences";

const KNOWN_LANDMARKS = [{ stepIndex: 0, category: "pharmacy" as const }];

function session(extra: Record<string, unknown> = {}): GroundMobileSession {
  const base = groundSessionFixture({ status: "active" });
  return {
    ...base,
    payload: {
      ...base.payload,
      startPackage: { ...base.payload.startPackage, ...extra } as never,
    },
  };
}

const ROUTE = "session-1:route:1";

describe("referenceRequestEffects", () => {
  it("asks when nothing is known about the route", () => {
    const s = session();
    expect(referenceRequestEffects(s)).toEqual([{ kind: "request-references", routeId: ROUTE }]);
  });

  it("asks for signals when only landmarks are known", () => {
    const s = session({ landmarkReferences: KNOWN_LANDMARKS });
    expect(referenceRequestEffects(s)).toHaveLength(1);
  });

  it("asks nothing when signals are known", () => {
    expect(
      referenceRequestEffects(session({ signalsAlong: [], signalSpans: [{ from: 0, to: 1 }] })),
    ).toEqual([]);
  });
});

describe("askForNextReferences", () => {
  // One degree of latitude is about 111 km.
  const route = {
    ...groundSessionFixture().payload.startPackage.route,
    geometry: [
      [8, 50],
      [8, 51],
      [8, 52],
    ],
  };
  const known = (to: number, extra: Record<string, unknown> = {}) =>
    session({ route, signalsAlong: [], signalSpans: [{ from: 0, to }], ...extra });

  /** Moves the driver through the positions and lists those at which the session asked. */
  function drive(current: GroundMobileSession, ...positions: number[]) {
    const askedAt: number[] = [];
    let next = current;
    for (const alongMeters of positions) {
      const moved = { ...next, payload: { ...next.payload, progress: { alongMeters } } };
      const outcome = askForNextReferences(moved);
      if (outcome.effects.length > 0) askedAt.push(alongMeters);
      next = outcome.session;
    }
    return { askedAt, session: next };
  }

  it("asks for the next stretch shortly before the known one ends", () => {
    const near = known(111_000);
    near.payload.progress = { alongMeters: 106_100 };
    expect(askForNextReferences(near).effects).toEqual([
      { kind: "request-references", routeId: ROUTE },
    ]);
    expect(drive(known(111_000), 103_900, 104_100, 105_900, 106_100).askedAt).toEqual([106_100]);
  });

  it("asks again only after more progress while the answer is missing", () => {
    expect(drive(known(111_000), 106_500, 108_400, 108_600, 110_500, 110_700).askedAt).toEqual([
      106_500, 108_600, 110_700,
    ]);
  });

  it("asks once while the position of a standing car drifts back and forth", () => {
    const drifting = Array.from({ length: 12 }, (_, i) => (i % 2 === 0 ? 107_998 : 108_002));
    const { askedAt, session: standing } = drive(known(113_000), ...drifting);
    expect(askedAt).toEqual([108_002]);

    // The stretch after the next one gets its own request.
    standing.payload.startPackage.signalSpans = [{ from: 0, to: 211_000 }];
    expect(drive(standing, 205_900, 206_100, 205_900, 206_100).askedAt).toEqual([206_100]);
  });

  it("asks again on the way when the first request failed, but not while it is under way", () => {
    const pending = session({ route });
    expect(drive(pending, 1_900, 2_100, 106_100).askedAt).toEqual([]);
    const failed = { ...pending, payload: { ...pending.payload, referencesFailed: true } };
    expect(drive(failed, 1_900, 2_100, 3_900, 4_200).askedAt).toEqual([2_100, 4_200]);
  });

  it("asks nothing offline, and at once when the connection is back", () => {
    const { askedAt, session: offline } = drive(
      { ...known(111_000), connectivity: "offline" },
      106_100,
      108_600,
    );
    expect(askedAt).toEqual([]);
    expect(drive({ ...offline, connectivity: "online" }, 108_700).askedAt).toEqual([108_700]);
  });

  it("asks nothing when the whole route is known", () => {
    expect(drive(known(223_000), 220_000, 222_000).askedAt).toEqual([]);
  });
});

describe("applyGroundReferences", () => {
  const LONG_ROUTE = {
    ...groundSessionFixture().payload.startPackage.route,
    geometry: Array.from({ length: 5 }, (_, i) => [8 + i * 0.01, 50]),
  };
  const NO_COUNTRIES = { startIndex: 0, byPoint: [null, null, null, null, null] };

  function apply(s: GroundMobileSession, answer: Partial<ReferenceOutcome>): GroundMobileSession {
    const outcome = { routeId: ROUTE, countries: NO_COUNTRIES, ...answer };
    const next = applyGroundReferences(s, outcome, 2_000)?.session;
    if (next?.kind !== "ground") throw new Error("no mutation");
    return next;
  }

  it("keeps the landmarks that are already known", () => {
    const { payload } = apply(session({ landmarkReferences: KNOWN_LANDMARKS }), {
      signalsAlong: [400],
      signalSpans: [{ from: 0, to: 1_200 }],
      landmarkReferences: [{ stepIndex: 0, category: "fuel" }],
    });
    expect(payload.startPackage.signalsAlong).toEqual([400]);
    expect(payload.startPackage.landmarkReferences).toEqual(KNOWN_LANDMARKS);
    expect(payload.referencesFailed).toBe(false);
  });

  it("adds a later stretch to what is known", () => {
    const s = session({
      route: LONG_ROUTE,
      signalsAlong: [400],
      signalSpans: [{ from: 0, to: 1_000 }],
      landmarkReferences: KNOWN_LANDMARKS,
      speedLimits: [50, 50, null, null],
      approachWayIds: { 1: 11 },
      routeCountries: [{ fromMeters: 0, toMeters: 1_000, countryCode: "AT" }],
    });
    const { startPackage } = apply(s, {
      signalsAlong: [1_500],
      signalSpans: [{ from: 1_000, to: 2_000 }],
      speedLimits: { startIndex: 1, byPoint: [null, 70, 80] },
      landmarkReferences: [{ stepIndex: 3, category: "fuel" }],
      approachWayIds: { 2: 12 },
      countries: { startIndex: 2, byPoint: ["DE", "DE", "DE"] },
    }).payload;
    expect(startPackage).toMatchObject({
      signalsAlong: [400, 1_500],
      signalSpans: [
        { from: 0, to: 1_000 },
        { from: 1_000, to: 2_000 },
      ],
      landmarkReferences: [...KNOWN_LANDMARKS, { stepIndex: 3, category: "fuel" }],
      // The last point's 80 is the limit of the road before it.
      speedLimits: [50, 50, 70, null],
      approachWayIds: { 1: 11, 2: 12 },
      routeCountries: [{ countryCode: "AT" }, { countryCode: "DE" }],
    });
    // Whoever holds the route can tell that it is still the same one.
    expect(startPackage.route).toBe(s.payload.startPackage.route);
  });

  it("does not count the lights of a stretch twice when it is answered twice", () => {
    const s = session({ signalsAlong: [400], signalSpans: [{ from: 0, to: 1_000 }] });
    const { startPackage } = apply(s, {
      signalsAlong: [400],
      signalSpans: [{ from: 0, to: 1_000 }],
    }).payload;
    expect(startPackage).toMatchObject({
      signalsAlong: [400],
      signalSpans: [{ from: 0, to: 1_000 }],
    });
  });

  it("counts a light once that stands where two stretches meet", () => {
    const s = session({ signalsAlong: [400, 999.6], signalSpans: [{ from: 0, to: 1_000 }] });
    const { startPackage } = apply(s, {
      signalsAlong: [1_000.2, 1_500],
      signalSpans: [{ from: 1_000, to: 2_000 }],
    }).payload;
    expect(startPackage.signalsAlong).toEqual([400, 999.6, 1_500]);
  });

  it("remembers a failure until the next answer", () => {
    const failed = apply(session(), { countries: undefined });
    expect(failed.payload.referencesFailed).toBe(true);
    const { payload } = apply(failed, { signalSpans: [{ from: 0, to: 1 }] });
    expect(payload.referencesFailed).toBe(false);
  });

  it("asks about the hazards again when a camera waited for the countries", () => {
    const hazards = (type: string) => ({
      incidents: [],
      incidentsComplete: false,
      incidentsMissing: false,
      alerts: [{ id: "a", type, coord: [8.685, 50.115], alongMeters: 700 }],
    });
    const asked = (type: string) => {
      const s = session({ hazards: hazards(type) });
      s.payload.hazardsAsked = { atMs: 1_000, bucket: 0 };
      return apply(s, {}).payload.hazardsAsked;
    };
    expect(asked("speed_camera")).toBeUndefined();
    expect(asked("railway_crossing")).toEqual({ atMs: 1_000, bucket: 0 });
  });

  it("drops an answer for a route the trip has left", () => {
    expect(applyGroundReferences(session(), { routeId: "another" }, 2_000)).toBeNull();
  });
});
