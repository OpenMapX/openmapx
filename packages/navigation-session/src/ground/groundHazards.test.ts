import {
  type GroundMobileSession,
  groundProgressSnapshotSchema,
  type RoadHazards,
} from "@openmapx/core/navigation";
import { describe, expect, it } from "vitest";
import { applySettingsPatch } from "../sessionSettings";
import { groundFullSnapshot, groundProgressSnapshot } from "../snapshots/groundSnapshot";
import type { HazardOutcome } from "./GroundHazardService";
import {
  activeAlertOf,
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
  const session = drivingAt(alongMeters, {
    ...options,
    settings: { incidentAlerts: true, avoidIncidents: true, speedCameraAlerts: true, ...settings },
    guided: {
      routeCountries: [{ fromMeters: 0, toMeters: 100_000, countryCode: "AT" }],
      hazards: held(hazards),
      ...guided,
    },
  });
  return seenAt(session, NOW);
}

/** The trip with its last position from this moment. */
function seenAt(session: GroundMobileSession, timestampMs: number): GroundMobileSession {
  const { coords, accuracy } = session.lastAcceptedFix ?? { coords: pointAt(0), accuracy: 5 };
  return { ...session, lastAcceptedFix: { coords, accuracy, timestampMs } };
}

describe("askForHazards", () => {
  it("asks at the start, on each new stretch, and again after two minutes", () => {
    const start = askForHazards(drivingAt(0), NOW);
    expect(start.effects).toEqual([{ kind: "request-hazards", routeId: routeIdOf(start.session) }]);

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
  const nothing = { items: [], complete: true };

  function apply(
    session: GroundMobileSession,
    answer: Partial<HazardOutcome>,
  ): RoadHazards | undefined {
    const mutation = applyGroundHazards(
      session,
      { routeId: routeIdOf(session), alerts: nothing, ...answer },
      NOW,
    );
    if (mutation?.session.kind !== "ground") return undefined;
    return mutation.session.payload.startPackage.hazards;
  }

  it("takes a complete answer as all there is, and remembers what the trip began with", () => {
    const first = apply(drivingAt(0), {
      incidents: {
        items: [incident(6_000), incident(9_000, { closesRoad: true })] as never,
        complete: true,
        noSource: false,
      },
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
          routeId: routeIdOf(session),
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

  it("drops an answer for another route", () => {
    expect(apply(drivingAt(0), { routeId: "another" })).toBeUndefined();
  });
});

describe("followHazards", () => {
  const follow = (session: GroundMobileSession) => followHazards(session, NOW);
  const shown = (session: GroundMobileSession) => activeAlertOf(session, NOW);

  it("warns of a camera once, after a turn prompt of the same moment", () => {
    const { session, effects } = follow(near(1_800, { alerts: [camera(2_000)] }));
    expect(shown(session)).toMatchObject({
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
    expect(shown(session)?.id).toBe("camera-2000");
    expect(effects).toEqual([]);
    session.payload.startPackage.settings.voiceEnabled = true;
    expect(follow(session).effects).toEqual([]);
  });

  it("does not speak for a position from a while ago", () => {
    const stale = seenAt(near(1_800, { alerts: [camera(2_000)] }), NOW - 60_000);
    const { session, effects } = follow(stale);
    expect(effects).toEqual([]);
    // The next position is still in time for it.
    expect(follow(seenAt(session, NOW)).effects).toHaveLength(1);
    // So is one that is estimated for now.
    expect(
      follow({ ...session, payload: { ...session.payload, coasting: true } }).effects,
    ).toHaveLength(1);
  });

  it("shows a warning no longer once the driver does not want it", () => {
    const session = near(1_800, { alerts: [camera(2_000)] });
    expect(shown(session)).not.toBeNull();
    const without = applySettingsPatch(session, { speedCameraAlerts: false }, NOW).session;
    expect(shown(without as GroundMobileSession)).toBeNull();
  });

  it("shows a crossing for pedestrians without a word", () => {
    const crossing = { ...camera(1_800), id: "zebra", type: "pedestrian_crossing" as const };
    const { session, effects } = follow(near(1_760, { alerts: [crossing] }));
    expect(shown(session)?.type).toBe("pedestrian_crossing");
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
    expect(shown(passed)).toBeNull();
    const off = { ...session, payload: { ...session.payload, offRoute: true } };
    expect(shown(off)).toBeNull();
  });

  it("tells what an incident is and what it costs", () => {
    const { session, effects } = follow(
      near(5_000, { incidents: [incident(6_000, { delaySeconds: 600 })] }),
    );
    expect(shown(session)).toMatchObject({
      type: "traffic_incident",
      eventType: "accident",
      delaySeconds: 600,
    });
    expect(effects).toEqual([expect.objectContaining({ kind: "speak", wait: true })]);
  });

  it("shows an incident of a class nobody has a word for as another one", () => {
    const eventType = "x".repeat(65);
    const session = near(5_000, { incidents: [incident(6_000, { eventType })] });
    expect(shown(session)?.eventType).toBe("other");
    expect(groundProgressSnapshotSchema.safeParse(groundProgressSnapshot(session)).success).toBe(
      true,
    );
  });

  it("warns of incidents neither offline nor when they are only wanted for the route", () => {
    const hazards = { incidents: [incident(6_000)] };
    expect(shown({ ...near(5_000, hazards), connectivity: "offline" })).toBeNull();
    expect(shown(near(5_000, hazards, { settings: { incidentAlerts: false } }))).toBeNull();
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
      expect(shown(near(1_800, { alerts: [camera(2_000)] }, { settings }))).toBeNull();
    });

    it("warns of none where the law forbids it", () => {
      expect(at("AT")).not.toBeNull();
      expect(at("DE")).toBeNull();
    });

    it("warns of none just behind a border into such a country", () => {
      const routeCountries = [
        { fromMeters: 0, toMeters: 2_500, countryCode: "AT" },
        { fromMeters: 2_500, toMeters: 100_000, countryCode: "DE" },
      ];
      expect(
        shown(near(1_800, { alerts: [camera(2_000)] }, { guided: { routeCountries } })),
      ).toBeNull();
    });

    it("checks both sides of the approach, including a border already passed", () => {
      const afterBorder = (border: number) => {
        const routeCountries = [
          { fromMeters: 0, toMeters: border, countryCode: "CH" },
          { fromMeters: border, toMeters: 100_000, countryCode: "AT" },
        ];
        return shown(near(1_800, { alerts: [camera(2_000)] }, { guided: { routeCountries } }));
      };
      expect(afterBorder(500)).toBeNull();
      expect(afterBorder(499)?.id).toBe("camera-2000");
    });

    it("waits until the countries on the way to it are known", () => {
      for (const routeCountries of [
        undefined,
        [{ fromMeters: 0, toMeters: 2_500, countryCode: "AT" }],
        [{ fromMeters: 1_700, toMeters: 100_000, countryCode: "AT" }],
      ]) {
        expect(
          shown(near(1_800, { alerts: [camera(2_000)] }, { guided: { routeCountries } })),
        ).toBeNull();
      }
    });

    it("trusts what was looked up where the route's countries have a gap", () => {
      expect(at(null)).toBeNull();
      expect(at(null, { countries: ["at", "at"] })).not.toBeNull();
      expect(at(null, { countries: ["at"] })).toBeNull();
      expect(at(null, { countries: ["at", null] })).toBeNull();
      expect(at(null, { countries: ["at", "de"] })).toBeNull();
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
    expect(shown(near(1_760, { alerts: [camera(1_790)] }, walking))).toBeNull();
  });
});

describe("withoutIncidents", () => {
  const closure = incident(1_900, { closesRoad: true });

  it("neither warns of an incident nor leaves the route for one until the next answer", () => {
    const session = near(1_800, { incidents: [closure] });
    expect(activeAlertOf(session, NOW)?.type).toBe("traffic_incident");
    expect(closureAhead(session, NOW)).toBe(true);

    const reconnected = { ...session, payload: withoutIncidents(session.payload) };
    expect(activeAlertOf(reconnected, NOW)).toBeNull();
    expect(closureAhead(reconnected, NOW)).toBe(false);
  });

  it("keeps an alert from the map, and what the route was planned with", () => {
    const { payload } = near(1_800, {
      alerts: [camera(2_000)],
      incidents: [closure],
      knownIncidentIds: ["known"],
    });
    expect(withoutIncidents(payload).startPackage.hazards).toMatchObject({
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

  it("is none aboard a ferry, where there is no road to turn into", () => {
    const session = near(8_900, { incidents: [closure] });
    expect(activeAlertOf(session, NOW)).not.toBeNull();
    session.payload.progress = { ...session.payload.progress, onFerry: true };
    expect(closed(session)).toBe(false);
    expect(activeAlertOf(session, NOW)).toBeNull();
  });

  it("waits for a measured position while the drive is estimated", () => {
    const estimated = near(1_000, { incidents: [closure] }, { payload: { coasting: true } });
    expect(closed(estimated)).toBe(false);
  });

  it("is one whatever else may be missing from the answer", () => {
    expect(closed(near(1_000, { incidents: [closure], incidentsComplete: false }))).toBe(true);
  });

  it("is none before anything was asked about the route", () => {
    const { knownIncidentIds: _none, ...unasked } = held({ incidents: [closure] });
    expect(closed(near(1_000, {}, { guided: { hazards: unasked } }))).toBe(false);
  });

  /** The trip after each of these answers about the road ahead. */
  function tripAfter(...answers: { items: object[]; complete: boolean }[]) {
    return answers.reduce(
      (session, answer) => {
        const incidents = { ...answer, noSource: false } as never;
        const outcome = { routeId: routeIdOf(session), alerts: { items: [], complete: true } };
        const mutation = applyGroundHazards(session, { ...outcome, incidents }, NOW);
        if (mutation?.session.kind !== "ground") throw new Error("no answer kept");
        return mutation.session;
      },
      near(1_000, {}, { guided: { hazards: undefined } }),
    );
  }

  it("counts from the first answer on, a partial or a failed one too", () => {
    const began = { items: [closure], complete: false };
    const nothing = { items: [], complete: false };
    // Planned around or through it: a source that never answers must not turn the trip round for it again and again.
    expect(closed(tripAfter(began))).toBe(false);
    expect(closed(tripAfter(began, began))).toBe(false);
    // Anything that shows up after that is new, however much is still missing.
    expect(closed(tripAfter(nothing, began))).toBe(true);
    const other = incident(12_000, { closesRoad: true });
    expect(closed(tripAfter(began, { items: [closure, other], complete: false }))).toBe(true);
  });

  it("is one when a closure known beforehand begins on the way", () => {
    const inAnHour = new Date(NOW + 3_600_000).toISOString();
    const night = incident(9_000, {
      impacts: [{ validity: { start: inAnHour }, closesRoad: true }],
    });
    const session = tripAfter({ items: [night], complete: true });
    expect(closureAhead(session, NOW)).toBe(false);
    expect(closureAhead(session, NOW + 3_600_000)).toBe(true);
  });

  it("is never one that nobody confirmed", () => {
    const report = incident(9_000, { unconfirmed: true, closesRoad: false });
    expect(closed(near(1_000, { incidents: [report] }))).toBe(false);
  });

  it("waits a minute after the last reroute", () => {
    const session = near(1_000, { incidents: [closure] });
    session.payload.tickState.lastRerouteAtMs = NOW - 30_000;
    expect(closed(session)).toBe(false);
    session.payload.tickState.lastRerouteAtMs = NOW - 61_000;
    expect(closed(session)).toBe(true);
  });
});

describe("an incident judged by the hour", () => {
  const HOUR = 3_600_000;
  const iso = (ms: number) => new Date(ms).toISOString();
  const closure = incident(1_900, {
    eventType: "closure",
    impacts: [{ validity: { start: iso(NOW + HOUR), end: iso(NOW + 2 * HOUR) }, closesRoad: true }],
  });
  const said = (session: GroundMobileSession, nowMs: number) =>
    followHazards(seenAt(session, nowMs), nowMs).effects.map((effect) =>
      effect.kind === "speak" ? effect.text : effect.kind,
    );

  it("is spoken and shown from the hour it begins to the hour it ends, with no new answer", () => {
    const session = { ...near(1_800, { incidents: [closure] }), locale: "de" as const };
    expect(said(session, NOW + HOUR - 1)).toEqual([]);
    expect(activeAlertOf(session, NOW + HOUR - 1)).toBeNull();
    expect(said(session, NOW + HOUR)).toEqual(["Sperrung in 100 m voraus. Straße gesperrt"]);
    expect(activeAlertOf(session, NOW + HOUR)?.id).toBe(closure.id);
    expect(said(session, NOW + 2 * HOUR)).toEqual([]);
    expect(activeAlertOf(session, NOW + 2 * HOUR)).toBeNull();
  });

  it("gives way to what holds now, however important it will be", () => {
    const now = incident(2_000, { severity: "minor" });
    expect(activeAlertOf(near(1_800, { incidents: [closure, now] }), NOW)?.id).toBe(now.id);
  });

  it("speaks up once more when works already announced close the road", () => {
    const works = incident(1_900, {
      eventType: "works",
      impacts: [
        { validity: {}, closesRoad: false },
        { validity: { start: iso(NOW + HOUR), end: iso(NOW + 2 * HOUR) }, closesRoad: true },
      ],
    });
    const heard = (session: GroundMobileSession, nowMs: number) =>
      followHazards(seenAt(session, nowMs), nowMs);
    const first = heard(near(1_800, { incidents: [works] }), NOW);
    expect(first.effects).toMatchObject([{ text: "Roadworks ahead in 100 m" }]);
    expect(heard(first.session, NOW + HOUR - 1).effects).toEqual([]);
    const shut = heard(first.session, NOW + HOUR);
    expect(shut.effects).toMatchObject([{ text: "Roadworks ahead in 100 m. Road closed" }]);
    // Opened again, it is the works the driver has heard of.
    expect(heard(shut.session, NOW + HOUR + 1).effects).toEqual([]);
    expect(heard(shut.session, NOW + 2 * HOUR).effects).toEqual([]);
  });

  it("mentions a report nobody confirmed as one, and raises no alarm on the screen", () => {
    const report = incident(1_900, { eventType: "closure", unconfirmed: true, closesRoad: false });
    const session = near(1_800, { incidents: [report] });
    expect(said({ ...session, locale: "de" }, NOW)).toEqual([
      "Unbestätigte Meldung: Sperrung in 100 m voraus",
    ]);
    expect(said({ ...session, locale: "en" }, NOW)).toEqual([
      "Unconfirmed report: Road closure ahead in 100 m",
    ]);
    expect(activeAlertOf(session, NOW)).toMatchObject({ unconfirmed: true, warn: false });
    expect(
      groundProgressSnapshotSchema.safeParse(groundProgressSnapshot(session, NOW)),
    ).toMatchObject({ success: true });
  });
});

describe("an incident past its serving deadline", () => {
  const END = NOW + 10_000;
  const closure = incident(1_900, { closesRoad: true, expiresAtMs: END });
  const later = (session: GroundMobileSession, nowMs: number) => seenAt(session, nowMs);

  it("is neither spoken, shown nor a reason to leave the route, with a fresh position and no new answer", () => {
    const session = near(1_800, { incidents: [closure] });
    expect(followHazards(later(session, END - 1), END - 1).effects).toHaveLength(1);
    expect(activeAlertOf(session, END - 1)?.id).toBe(closure.id);
    expect(closureAhead(session, END - 1)).toBe(true);

    const due = later(session, END);
    expect(followHazards(due, END)).toEqual({ session: due, effects: [] });
    expect(activeAlertOf(due, END)).toBeNull();
    expect(closureAhead(due, END)).toBe(false);
  });

  it("gives way to the next one that still holds", () => {
    const next = incident(2_100, { expiresAtMs: END + 60_000 });
    const session = near(1_800, { incidents: [closure, next], alerts: [camera(2_000)] });
    expect(activeAlertOf(session, NOW)?.id).toBe(closure.id);
    expect(activeAlertOf(session, END)?.id).toBe(next.id);
    expect(activeAlertOf(session, END + 60_000)?.id).toBe("camera-2000");
  });

  it("is not kept by an answer that something is missing from", () => {
    const session = near(1_800, { incidents: [closure, incident(5_000)] });
    const failed = { items: [], complete: false, noSource: false };
    const keptAt = (nowMs: number) => {
      const mutation = applyGroundHazards(
        session,
        { routeId: routeIdOf(session), alerts: { items: [], complete: false }, incidents: failed },
        nowMs,
      );
      if (mutation?.session.kind !== "ground") throw new Error("no answer kept");
      return mutation.session.payload.startPackage.hazards?.incidents.map(({ id }) => id);
    };
    expect(keptAt(END - 1)).toEqual([closure.id, "incident-5000"]);
    expect(keptAt(END)).toEqual(["incident-5000"]);
  });

  it("is left out of what the page is told", () => {
    const session = near(1_800, { incidents: [closure] });
    expect(groundProgressSnapshot(session, END - 1).activeAlert?.id).toBe(closure.id);
    expect(groundProgressSnapshot(session, END).activeAlert).toBeNull();
    expect(groundFullSnapshot(session, false, END).hazards).toEqual({ incidents: [] });
  });
});
