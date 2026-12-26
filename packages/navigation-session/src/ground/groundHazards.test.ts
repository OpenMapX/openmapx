import type { GroundMobileSession, RoadHazards } from "@openmapx/core/navigation";
import { describe, expect, it } from "vitest";
import type { HazardOutcome } from "./GroundHazardService";
import {
  applyGroundHazards,
  askForHazards,
  closureAhead,
  followHazards,
  withoutIncidents,
} from "./groundHazards";
import { type DriveOptions, drivingAt, pointAt, routeIdOf } from "./testing/straightRoad";

const NOW = 1_800_000_500_000;

const camera = (alongMeters: number, extra = {}) => ({
  id: `camera-${alongMeters}`,
  type: "speed_camera" as const,
  coord: pointAt(alongMeters),
  alongMeters,
  ...extra,
});
const incident = (alongMeters: number, extra = {}) => ({
  id: `incident-${alongMeters}`,
  type: "traffic_incident" as const,
  coord: pointAt(alongMeters),
  alongMeters,
  severity: "high",
  eventType: "accident",
  approach: { leadSec: 60, minM: 500, maxM: 2_000 },
  ...extra,
});

const held = (extra: Partial<RoadHazards> = {}): RoadHazards => ({
  incidents: [],
  incidentsComplete: true,
  incidentsMissing: false,
  knownIncidentIds: [],
  alerts: [],
  ...extra,
});

/** A trip that knows of these hazards and wants to hear of all of them. */
function near(
  alongMeters: number,
  hazards: Partial<RoadHazards>,
  { settings, guided, ...options }: DriveOptions = {},
): GroundMobileSession {
  return drivingAt(alongMeters, {
    ...options,
    settings: { incidentAlerts: true, avoidIncidents: true, speedCameraAlerts: true, ...settings },
    guided: {
      routeCountries: [{ fromMeters: 0, toMeters: 100_000, countryCode: "AT" }],
      hazards: held(hazards),
      ...guided,
    },
  });
}

describe("askForHazards", () => {
  it("asks at the start, on each new stretch, and again after two minutes", () => {
    const start = askForHazards(drivingAt(0), NOW);
    expect(start.effects).toEqual([
      { kind: "request-hazards", requestId: routeIdOf(start.session) },
    ]);

    const { hazardsAsked } = start.session.payload;
    const later = (alongMeters: number, ms: number) =>
      askForHazards(drivingAt(alongMeters, { payload: { hazardsAsked } }), NOW + ms).effects.length;
    expect(later(4_900, 60_000)).toBe(0);
    expect(later(5_100, 60_000)).toBe(1);
    expect(later(4_900, 120_000)).toBe(1);
  });

  it("asks nothing while offline", () => {
    const offline = { ...drivingAt(0), connectivity: "offline" as const };
    expect(askForHazards(offline, NOW)).toEqual({ session: offline, effects: [] });
  });
});

describe("applyGroundHazards", () => {
  type Answer = Extract<HazardOutcome, { ok: true }>;
  const nothing = { items: [], complete: true };

  function apply(session: GroundMobileSession, answer: Partial<Answer>): RoadHazards | undefined {
    const mutation = applyGroundHazards(
      session,
      {
        ok: true,
        requestId: routeIdOf(session),
        sessionId: session.sessionId,
        alerts: nothing,
        ...answer,
      },
      NOW,
    );
    if (mutation?.session.kind !== "ground") return undefined;
    return mutation.session.payload.startPackage.hazards;
  }

  it("takes a complete answer as all there is, and remembers what the trip began with", () => {
    const first = apply(drivingAt(0), {
      incidents: { items: [incident(9_000)] as never, complete: true, noSource: false },
      alerts: { items: [camera(2_000)], complete: true },
    });
    expect(first).toMatchObject({
      incidentsComplete: true,
      knownIncidentIds: ["incident-9000"],
      alerts: [{ id: "camera-2000" }],
    });

    const second = apply(drivingAt(0, { guided: { hazards: first } }), {
      incidents: { items: [incident(4_000)] as never, complete: true, noSource: false },
    });
    expect(second?.incidents.map(({ id }) => id)).toEqual(["incident-4000"]);
    expect(second?.alerts).toEqual([]);
    expect(second).toMatchObject({ incidentsComplete: true, knownIncidentIds: ["incident-9000"] });
  });

  it("adds what an incomplete answer has, and withdraws nothing for it", () => {
    const hazards = held({ incidents: [incident(9_000)], alerts: [camera(2_000)] });
    const next = apply(drivingAt(0, { guided: { hazards } }), {
      incidents: { items: [incident(4_000)] as never, complete: false, noSource: false },
      alerts: { items: [], complete: false },
    });
    expect(next?.incidents.map(({ alongMeters }) => alongMeters)).toEqual([4_000, 9_000]);
    expect(next?.alerts).toHaveLength(1);
    expect(next).toMatchObject({ incidentsComplete: false, incidentsMissing: true });
  });

  it("does not call an instance without a source of incidents one that failed", () => {
    const next = apply(drivingAt(0), {
      incidents: { items: [], complete: false, noSource: true },
    });
    expect(next).toMatchObject({ incidentsComplete: false, incidentsMissing: false });
  });

  it("forgets the incidents once the driver does not want them", () => {
    const hazards = held({ incidents: [incident(9_000)] });
    const next = apply(drivingAt(0, { guided: { hazards } }), {});
    expect(next?.incidents).toEqual([]);
    expect(next).not.toHaveProperty("knownIncidentIds");
  });

  it("takes no incidents from an answer that comes during an outage", () => {
    const hazards = held({ knownIncidentIds: ["known"] });
    const offline = { ...drivingAt(0, { guided: { hazards } }), connectivity: "offline" as const };
    const next = apply(offline, {
      incidents: { items: [incident(4_000)] as never, complete: true, noSource: false },
      alerts: { items: [camera(2_000)], complete: true },
    });
    expect(next?.incidents).toEqual([]);
    expect(next?.alerts).toHaveLength(1);
    expect(next?.knownIncidentIds).toEqual(["known"]);
  });

  it("asks again for a camera when the countries on the way to it turned out unknown meanwhile", () => {
    const askedAgain = (countryCode: string | null, extra = {}, speedCameraAlerts = true) => {
      const { session } = askForHazards(
        drivingAt(0, {
          settings: { speedCameraAlerts },
          guided: { routeCountries: [{ fromMeters: 0, toMeters: 100_000, countryCode }] },
        }),
        NOW,
      );
      const mutation = applyGroundHazards(
        session,
        {
          ok: true,
          requestId: routeIdOf(session),
          sessionId: session.sessionId,
          alerts: { items: [camera(2_000, extra)], complete: true },
        },
        NOW,
      );
      return askForHazards(mutation?.session as GroundMobileSession, NOW).effects.length > 0;
    };
    expect(askedAgain(null)).toBe(true);
    expect(askedAgain(null, { countries: [null, null] })).toBe(false);
    expect(askedAgain(null, {}, false)).toBe(false);
    expect(askedAgain("AT")).toBe(false);
  });

  it("drops an answer for another route, another trip, or a trip that ended", () => {
    const session = drivingAt(0);
    expect(apply(session, { requestId: "another" })).toBeUndefined();
    expect(apply(session, { sessionId: "another" })).toBeUndefined();
    expect(apply({ ...session, status: "arrived" }, {})).toBeUndefined();
  });
});

describe("followHazards", () => {
  const follow = (session: GroundMobileSession, atMs = NOW) => followHazards(session, atMs, NOW);
  const shown = (session: GroundMobileSession) => follow(session).session.payload.activeAlert;

  it("warns of a camera once, after a turn prompt of the same moment", () => {
    const { session, effects } = follow(near(1_800, { alerts: [camera(2_000)] }));
    expect(session.payload.activeAlert).toMatchObject({
      id: "camera-2000",
      type: "speed_camera",
      distanceMeters: 200,
    });
    expect(effects).toEqual([
      {
        kind: "speak",
        cueId: "session-1:alert:camera-2000",
        text: "Speed camera",
        locale: "en",
        wait: true,
      },
    ]);
    expect(follow(session).effects).toEqual([]);
  });

  it("does not announce later what was on the screen while the voice was off", () => {
    const quiet = near(1_800, { alerts: [camera(2_000)] }, { settings: { voiceEnabled: false } });
    const { session, effects } = follow(quiet);
    expect(session.payload.activeAlert?.id).toBe("camera-2000");
    expect(effects).toEqual([]);
    session.payload.startPackage.settings.voiceEnabled = true;
    expect(follow(session).effects).toEqual([]);
  });

  it("does not speak for a position from a while ago", () => {
    const { session, effects } = follow(near(1_800, { alerts: [camera(2_000)] }), NOW - 60_000);
    expect(effects).toEqual([]);
    // The next position is still in time for it.
    expect(follow(session).effects).toHaveLength(1);
  });

  it("shows a crossing for pedestrians without a word", () => {
    const crossing = { ...camera(1_800), id: "zebra", type: "pedestrian_crossing" as const };
    const { session, effects } = follow(near(1_760, { alerts: [crossing] }));
    expect(session.payload.activeAlert?.type).toBe("pedestrian_crossing");
    expect(effects).toEqual([]);
  });

  it("removes the alert once it is behind, and off the route", () => {
    const { session } = follow(near(1_800, { alerts: [camera(2_000)] }));
    const passed = {
      ...session,
      payload: {
        ...session.payload,
        progress: { alongMeters: 2_100, distanceRemaining: 97_900, speedMps: 20 },
      },
    };
    expect(follow(passed).session.payload).not.toHaveProperty("activeAlert");
    const off = { ...session, payload: { ...session.payload, offRoute: true } };
    expect(follow(off).session.payload).not.toHaveProperty("activeAlert");
  });

  it("tells what an incident is and what it costs", () => {
    const { session, effects } = follow(
      near(5_000, { incidents: [incident(6_000, { delaySeconds: 600 })] }),
    );
    expect(session.payload.activeAlert).toMatchObject({
      type: "traffic_incident",
      eventType: "accident",
      delaySeconds: 600,
    });
    expect(effects).toEqual([expect.objectContaining({ kind: "speak", wait: true })]);
  });

  it("warns of incidents neither offline nor when they are only wanted for the route", () => {
    const hazards = { incidents: [incident(6_000)] };
    expect(shown({ ...near(5_000, hazards), connectivity: "offline" })).toBeUndefined();
    expect(shown(near(5_000, hazards, { settings: { incidentAlerts: false } }))).toBeUndefined();
  });

  it("keeps warning of what the map knows while offline", () => {
    const offline = {
      ...near(1_800, { alerts: [camera(2_000)] }),
      connectivity: "offline" as const,
    };
    expect(shown(offline)?.id).toBe("camera-2000");
  });

  describe("cameras", () => {
    const at = (countryCode: string | null, extra = {}, along = 1_800) =>
      shown(
        near(
          along,
          { alerts: [camera(2_000, extra)] },
          { guided: { routeCountries: [{ fromMeters: 0, toMeters: 100_000, countryCode }] } },
        ),
      );

    it("warns of none that the driver did not ask for", () => {
      const settings = { speedCameraAlerts: false };
      expect(shown(near(1_800, { alerts: [camera(2_000)] }, { settings }))).toBeUndefined();
    });

    it("warns of none where the law forbids it", () => {
      expect(at("AT")).toBeDefined();
      expect(at("DE")).toBeUndefined();
    });

    it("warns of none just behind a border into such a country", () => {
      const routeCountries = [
        { fromMeters: 0, toMeters: 2_500, countryCode: "AT" },
        { fromMeters: 2_500, toMeters: 100_000, countryCode: "DE" },
      ];
      expect(
        shown(near(1_800, { alerts: [camera(2_000)] }, { guided: { routeCountries } })),
      ).toBeUndefined();
    });

    it("waits until the countries on the way to it are known", () => {
      for (const routeCountries of [
        undefined,
        [{ fromMeters: 0, toMeters: 2_500, countryCode: "AT" }],
      ]) {
        expect(
          shown(near(1_800, { alerts: [camera(2_000)] }, { guided: { routeCountries } })),
        ).toBeUndefined();
      }
    });

    it("trusts what was looked up where the route's countries have a gap", () => {
      expect(at(null)).toBeUndefined();
      expect(at(null, { countries: ["at", "at"] })).toBeDefined();
      expect(at(null, { countries: ["at", null] })).toBeUndefined();
      expect(at(null, { countries: ["at", "de"] })).toBeUndefined();
    });
  });

  it("warns of a camera near a destination that the router says is further than it is", () => {
    const known = near(
      800,
      { alerts: [camera(900)] },
      {
        lengthMeters: 1_000,
        guided: { routeCountries: [{ fromMeters: 0, toMeters: 1_000, countryCode: "AT" }] },
      },
    );
    (known.payload.progress as { distanceRemaining: number }).distanceRemaining = 300;
    expect(shown(known)?.id).toBe("camera-900");
  });

  it("warns pedestrians of level crossings only", () => {
    const hazards = {
      alerts: [camera(1_790), { ...camera(1_800), id: "rail", type: "railway_crossing" as const }],
    };
    const walking = { guided: { mode: "walking" as const }, speedMps: 1.4 };
    expect(shown(near(1_760, hazards, walking))?.id).toBe("rail");
    expect(shown(near(1_760, { alerts: [camera(1_790)] }, walking))).toBeUndefined();
  });
});

describe("withoutIncidents", () => {
  const closure = incident(1_900, { closesRoad: true });

  it("neither warns of an incident nor leaves the route for one until the next answer", () => {
    const { session } = followHazards(near(1_800, { incidents: [closure] as never }), NOW, NOW);
    expect(session.payload.activeAlert?.type).toBe("traffic_incident");
    expect(closureAhead(session, NOW)).toBe(true);

    const reconnected = { ...session, payload: withoutIncidents(session.payload) };
    expect(reconnected.payload.activeAlert).toBeUndefined();
    expect(followHazards(reconnected, NOW, NOW).session.payload.activeAlert).toBeUndefined();
    expect(closureAhead(reconnected, NOW)).toBe(false);
  });

  it("keeps an alert from the map, and what the route was planned with", () => {
    const { session } = followHazards(
      near(1_800, { alerts: [camera(2_000)], incidents: [closure], knownIncidentIds: ["known"] }),
      NOW,
      NOW,
    );
    const { activeAlert, startPackage } = withoutIncidents({
      ...session.payload,
      activeAlert: { id: "camera-2000", type: "speed_camera", distanceMeters: 200, warn: true },
    });
    expect(activeAlert?.id).toBe("camera-2000");
    expect(startPackage.hazards).toMatchObject({
      alerts: [{ id: "camera-2000" }],
      knownIncidentIds: ["known"],
    });
  });

  it("applies to a trip that has not asked for minutes, because it was closed", () => {
    const asked = (agoMs: number) =>
      askForHazards(
        near(
          1_800,
          { incidents: [closure] },
          { payload: { hazardsAsked: { atMs: NOW - agoMs, bucket: 0 } } },
        ),
        NOW,
      ).session.payload.startPackage.hazards?.incidents;
    expect(asked(150_000)).toHaveLength(1);
    expect(asked(600_000)).toEqual([]);
  });
});

describe("closureAhead", () => {
  const closure = incident(9_000, { closesRoad: true });
  const closed = (session: GroundMobileSession) => closureAhead(session, NOW);

  it("is a reason to leave the route when it appeared during the trip", () => {
    expect(closed(near(1_000, { incidents: [closure] }))).toBe(true);
    expect(closed(near(1_000, { incidents: [incident(9_000)] }))).toBe(false);
  });

  it("is none when the route was planned with it", () => {
    expect(closed(near(1_000, { incidents: [closure], knownIncidentIds: [closure.id] }))).toBe(
      false,
    );
  });

  it("is none behind the driver, far ahead, or for who wants to stay on the route", () => {
    expect(closed(near(9_100, { incidents: [closure] }))).toBe(false);
    expect(closed(near(1_000, { incidents: [incident(30_000, { closesRoad: true })] }))).toBe(
      false,
    );
    expect(
      closed(near(1_000, { incidents: [closure] }, { settings: { avoidIncidents: false } })),
    ).toBe(false);
  });

  it("is none by an answer that something may be missing from", () => {
    expect(closed(near(1_000, { incidents: [closure], incidentsComplete: false }))).toBe(false);
  });

  it("waits a minute after the last reroute", () => {
    const session = near(1_000, { incidents: [closure] });
    session.payload.tickState.lastRerouteAtMs = NOW - 30_000;
    expect(closed(session)).toBe(false);
    session.payload.tickState.lastRerouteAtMs = NOW - 61_000;
    expect(closed(session)).toBe(true);
  });
});
