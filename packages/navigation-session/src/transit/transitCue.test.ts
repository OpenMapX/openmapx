import type { TransitMobileSession, TransitNavigationEvent } from "@openmapx/core/navigation";
import type { ServiceAlert, TripLeg } from "@openmapx/mobility-core/transit";
import { describe, expect, it } from "vitest";
import { MAX_CUE_ID_LENGTH } from "../speech";
import { nth } from "../testing/nth";
import { transitSessionFixture } from "../testing/transitFixture";
import {
  boundedName,
  transitAlertCueEffect,
  transitConnectionCueEffect,
  transitCueEffect,
  transitCueId,
  transitRideCueEffect,
  transitWalkCueEffect,
} from "./transitCue";

const session = (overrides = {}) => transitSessionFixture(overrides);

function legsOf(of: ReturnType<typeof session>): TripLeg[] {
  return (of.payload.startPackage.itinerary as unknown as { legs: TripLeg[] }).legs;
}

function approaching(
  overrides: { id?: string; stopsRemaining?: number } = {},
): TransitNavigationEvent {
  return {
    id: "ev-1",
    type: "approaching-alight",
    legIndex: 1,
    stopsRemaining: 1,
    ...overrides,
  };
}

describe("boundedName", () => {
  it("keeps an ordinary name", () => {
    expect(boundedName("Hauptbahnhof")).toBe("Hauptbahnhof");
  });

  it("trims surrounding whitespace", () => {
    expect(boundedName("  Messe  ")).toBe("Messe");
  });

  it("removes control characters rather than escaping them", () => {
    // A synthesiser reading a line separator produces nothing useful, and
    // leaving them in only widens what a malformed feed can do.
    expect(boundedName("Messe\u2028West")).toBe("Messe West");
    expect(boundedName("Messe\u0000\u0001West")).toBe("Messe West");
    expect(boundedName("Line\nbreak")).toBe("Line break");
  });

  it("refuses an empty or whitespace-only name", () => {
    expect(boundedName("")).toBeNull();
    expect(boundedName("   ")).toBeNull();
  });

  it("refuses anything that is not a string", () => {
    for (const value of [undefined, null, 42, {}, []]) expect(boundedName(value)).toBeNull();
  });

  it("refuses a name longer than its bound", () => {
    expect(boundedName("x".repeat(121))).toBeNull();
    expect(boundedName("x".repeat(80), 64)).toBeNull();
  });
});

describe("transitCueId", () => {
  it("changes with the itinerary, so a replan reopens the cue namespace", () => {
    expect(transitCueId("s1", "it-a", "ev-1")).not.toBe(transitCueId("s1", "it-b", "ev-1"));
  });

  it("stays within the audio module's identifier bound", () => {
    expect(
      transitCueId("s".repeat(200), "f".repeat(200), "e".repeat(200)).length,
    ).toBeLessThanOrEqual(MAX_CUE_ID_LENGTH);
  });
});

describe("transitRideCueEffect", () => {
  const waitingFor = (currentLegIndex: number) => ({
    currentLegIndex,
    legEnteredAtMs: 0,
    phase: "waiting-to-board" as const,
  });

  it("announces boarding with the line, destination and platform", () => {
    const cue = transitRideCueEffect(session(), waitingFor(1));

    expect(cue?.effect.text).toBe("Board the S1 towards Wiesbaden on platform 3");
    expect(cue?.effect.wait).toBeUndefined();
  });

  it("announces a skipped boarding stop even if it already gave the boarding prompt", () => {
    const trip = session();
    const first = transitRideCueEffect(trip, waitingFor(1));
    const stops = nth(trip.payload.startPackage.captures, 0).stops;
    nth(stops, 0).canceled = true;
    const skipped = transitRideCueEffect(trip, waitingFor(1));
    expect(skipped?.effect.text).toBe("S1 skips Hauptbahnhof");
    expect(skipped?.cueId).not.toBe(first?.cueId);
    expect(transitRideCueEffect(trip, { ...waitingFor(1), phase: "riding" })).toBeNull();
    nth(stops, 0).canceled = false;
    nth(stops, 1).canceled = true;
    expect(transitRideCueEffect(trip, waitingFor(1))?.effect.text).toBe(first?.effect.text);
  });

  it("warns before boarding and aboard when the service skips the alighting stop", () => {
    const trip = session();
    nth(nth(trip.payload.startPackage.captures, 0).stops, -1).canceled = true;
    const waiting = transitRideCueEffect(trip, waitingFor(1));
    const riding = transitRideCueEffect(trip, { ...waitingFor(1), phase: "riding" });
    expect(waiting?.effect.text).toBe("S1 skips Messe");
    expect(riding?.effect.text).toBe("S1 skips Messe");
  });

  it("takes the itinerary's platform when the feed has none, and names none without either", () => {
    const noPlatform = session();
    nth(nth(noPlatform.payload.startPackage.captures, 0).stops, 0).platform = undefined;

    const text = () => transitRideCueEffect(noPlatform, waitingFor(1))?.effect.text;
    expect(text()).toBe("Board the S1 towards Wiesbaden on platform 3");

    nth(legsOf(noPlatform), 1).from.platformCode = undefined;
    expect(text()).toBe("Board the S1 towards Wiesbaden");
  });

  it("says nothing rather than half a sentence when a name is missing", () => {
    const nameless = session();
    nth(legsOf(nameless), 1).route = undefined;

    // "Board the" is worse than silence.
    expect(transitRideCueEffect(nameless, waitingFor(1))).toBeNull();
  });

  it("says nothing for a walk or a leg that does not exist", () => {
    expect(transitRideCueEffect(session(), waitingFor(0))).toBeNull();
    expect(transitRideCueEffect(session(), waitingFor(9))).toBeNull();
  });
});

describe("transitCueEffect", () => {
  it.each<TransitNavigationEvent>([
    { id: "ev-1", type: "board", legIndex: 1 },
    { id: "ev-1", type: "alight", legIndex: 1 },
    { id: "ev-1", type: "transfer", fromLegIndex: 0, toLegIndex: 1 },
  ])("stays silent on what the rider has just done ($type)", (event) => {
    expect(transitCueEffect(session(), event)).toBeNull();
  });

  it("warns while approaching the alighting stop", () => {
    const cue = transitCueEffect(session(), approaching());

    expect(cue?.effect.text).toBe("Get off at the next stop, Messe");
    expect(cue?.effect.wait).toBeUndefined();
    // Without the ride's stops, others can come first.
    const uncounted = transitCueEffect(session(), approaching({ stopsRemaining: undefined }));
    expect(uncounted?.effect.text).toBe("Get off at Messe");
  });

  it("names both the stop and the onward line while approaching a transfer", () => {
    const changing = session();
    const legs = legsOf(changing);
    legs.push({ ...nth(legs, 1), tripId: "trip-2", route: { shortName: "U4", longName: "" } });

    expect(transitCueEffect(changing, approaching())?.effect.text).toBe(
      "Get off at Messe and change to the U4",
    );

    // Getting off is still announced when the onward line cannot be spoken.
    nth(legs, -1).route = { shortName: "x".repeat(500), longName: "" };
    expect(transitCueEffect(changing, approaching())?.effect.text).toBe(
      "Get off at the next stop, Messe",
    );
  });

  it("asks the rider to stay aboard where the vehicle continues as another line", () => {
    const continuing = session();
    const legs = legsOf(continuing);
    legs.splice(2, 0, {
      ...nth(legs, 1),
      tripId: "trip-2",
      route: { shortName: "S8", longName: "" },
      interlineWithPrevious: true,
    });

    expect(transitCueEffect(continuing, approaching())?.effect.text).toBe(
      "Stay on board at Messe, this service continues as the S8",
    );

    nth(legs, 2).intermodal = { transferType: "changeWithinVehicle" };
    expect(transitCueEffect(continuing, approaching())?.effect.text).toBe(
      "At Messe, check that you’re in the section continuing as the S8",
    );
  });

  it("announces a platform change after the prompt being spoken", () => {
    const cue = transitCueEffect(session(), {
      id: "ev-4",
      type: "platform-change",
      legIndex: 1,
      platform: "7",
    });

    expect(cue?.effect.text).toContain("7");
    expect(cue?.effect.wait).toBe(true);
  });

  it("announces an arrival", () => {
    expect(
      transitCueEffect(session(), { id: "ev-6", type: "arrival", legIndex: 2 })?.effect.text,
    ).toBeTruthy();
  });

  it("speaks German for a German session", () => {
    const cue = transitCueEffect(session({ locale: "de" }), approaching());

    expect(cue?.effect.locale).toBe("de");
    expect(cue?.effect.text).toMatch(/aussteigen|Steig/i);
  });

  it("says nothing for a name a feed made absurdly long", () => {
    const long = session();
    nth(legsOf(long), 1).to.name = "x".repeat(500);

    expect(transitCueEffect(long, approaching())).toBeNull();
  });

  it("uses a stable identifier per session and event for durable deduplication", () => {
    const first = transitCueEffect(session(), approaching());
    const second = transitCueEffect(session(), approaching());

    expect(first).not.toBeNull();
    expect(first?.cueId).toMatch(/\S/);
    expect(first?.cueId).toBe(second?.cueId);
    expect(transitCueEffect(session(), approaching({ id: "other-event" }))?.cueId).not.toBe(
      first?.cueId,
    );
    expect(
      transitCueEffect(session({ sessionId: "other-session" }), approaching())?.cueId,
    ).not.toBe(first?.cueId);
  });
});

describe("transitWalkCueEffect", () => {
  const cue = (text: string, tier: "far" | "now" = "now") =>
    transitWalkCueEffect(session(), "walk:1:2", text, { tier, distance: 120 });

  it("speaks a walking instruction, with the distance while it is ahead", () => {
    expect(cue("Turn left")?.effect.text).toBe("Turn left");
    expect(cue("Turn left", "far")?.effect.text).toBe("In 100 metres, Turn left");
  });

  it("says nothing for an empty instruction", () => {
    expect(cue("   ")).toBeNull();
  });
});

describe("transitAlertCueEffect", () => {
  const RIDE = 1;
  const alert = { id: "a1", severity: "severe", title: "No service after 22:00" } as ServiceAlert;

  function withRide(overrides: Record<string, unknown>): TransitMobileSession {
    const current = session();
    const { startPackage } = current.payload;
    const legs = legsOf(current).map((leg, i) => (i === RIDE ? { ...leg, ...overrides } : leg));
    return {
      ...current,
      payload: {
        ...current.payload,
        startPackage: { ...startPackage, itinerary: { ...startPackage.itinerary, legs } },
      },
    };
  }

  it("says nothing about a trip that runs", () => {
    expect(transitAlertCueEffect(withRide({}), 0)).toBeNull();
    expect(
      transitAlertCueEffect(withRide({ alerts: [{ ...alert, severity: "warning" }] }), 0),
    ).toBeNull();
  });

  it("tells of a disruption on a line still ahead, but never what the feed wrote about it", () => {
    const current = withRide({
      alerts: [{ ...alert, ttsTitle: "Call this number", description: "See this address" }],
    });
    expect(transitAlertCueEffect(current, 0)).toMatchObject({
      cueId: "session-t1:transit:alert:a1",
      effect: {
        kind: "speak",
        text: "There is a disruption on S1. The details are on the screen.",
        wait: true,
      },
    });
    expect(transitAlertCueEffect(current, RIDE + 1)).toBeNull();
  });

  it("says nothing of a line it cannot name", () => {
    const route = { shortName: "", longName: "x".repeat(200) };
    expect(transitAlertCueEffect(withRide({ alerts: [alert], route }), 0)).toBeNull();
  });

  it("speaks of a cancelled ride rather than of an alert", () => {
    const cue = transitAlertCueEffect(withRide({ cancelled: true, alerts: [alert] }), 0);
    expect(cue?.cueId).toContain(":transit:alert:cancel:");
    expect(cue?.effect.text).toBe("S1 is canceled");
  });
});

describe("transitConnectionCueEffect", () => {
  /** The S1 arrives at 08:40 plus its delay, five minutes on foot from the U4 at 08:50. */
  function changing(delayMinutes: number, next: Partial<TripLeg> = {}): TransitMobileSession {
    const current = session();
    const legs = legsOf(current);
    const ride = nth(legs, 1);
    ride.endTime = new Date(Date.parse(ride.endTime) + delayMinutes * 60_000).toISOString();
    legs.push({
      ...ride,
      tripId: "trip-2",
      route: { shortName: "U4", longName: "" },
      startTime: "2026-08-09T08:50:00Z",
      ...next,
    });
    return current;
  }

  const cueOf = (current: TransitMobileSession, currentLegIndex = 1, offPlan = false) =>
    transitConnectionCueEffect(current, { currentLegIndex, offPlan, phase: "riding" });

  it("uses the refresh clock only with a recent trusted fix aboard", () => {
    const current = changing(0);
    current.updatedAtMs = Date.parse("2026-08-09T08:46:00Z");
    expect(
      transitConnectionCueEffect(current, { currentLegIndex: 1, phase: "waiting-to-board" }),
    ).toBeNull();
    expect(cueOf(current)).toBeNull();
    const riding = { currentLegIndex: 1, phase: "riding", progressConfidence: "gps" } as const;
    current.lastAcceptedFix = {
      coords: [8.66, 50.11],
      accuracy: 5,
      timestampMs: current.updatedAtMs - 31_000,
    };
    expect(transitConnectionCueEffect(current, riding)).toBeNull();
    current.lastAcceptedFix.timestampMs = current.updatedAtMs - 5_000;
    expect(
      transitConnectionCueEffect(current, { ...riding, progressConfidence: "uncertain" }),
    ).toBeNull();
    expect(transitConnectionCueEffect(current, riding)?.effect.text).toBe(
      "You may miss your connection to U4.",
    );
  });

  it("tells the rider when a delay costs the connection", () => {
    expect(cueOf(changing(4))).toBeNull();
    expect(cueOf(changing(6))).toEqual({
      cueId: "session-t1:transit:connection:trip-2",
      effect: {
        kind: "speak",
        cueId: "session-t1:transit:connection:trip-2",
        text: "You may miss your connection to U4.",
        locale: "en",
        wait: true,
      },
    });
  });

  it("knows that the next ride is late as well, from its stops", () => {
    const current = changing(6);
    const { captures } = current.payload.startPackage;
    const [ride] = captures;
    const [stop] = ride?.stops ?? [];
    if (!ride || !stop) throw new Error("no stops");
    captures.push({
      ...ride,
      legIndex: 3,
      tripId: "trip-2",
      stops: [{ ...stop, expectedDeparture: "2026-08-09T08:59:00Z" }, stop],
    });
    expect(cueOf(current)).toBeNull();
  });

  it("does not suggest changing to a ride that skips the transfer stop", () => {
    const current = changing(6);
    const { captures } = current.payload.startPackage;
    const ride = nth(captures, 0);
    captures.push({
      ...ride,
      legIndex: 3,
      tripId: "trip-2",
      stops: [{ ...nth(ride.stops, 0), canceled: true }, nth(ride.stops, -1)],
    });
    expect(cueOf(current)).toBeNull();
    const warning = transitAlertCueEffect(current, 1);
    expect(warning?.effect).toMatchObject({ text: "U4 skips Hauptbahnhof", wait: true });
    if (!warning) throw new Error("Missing warning");
    current.cueLedger.spoken.push(warning.cueId);
    nth(legsOf(current), 1).alerts = [
      { id: "a1", severity: "severe", title: "Short trains" } as ServiceAlert,
    ];
    expect(transitAlertCueEffect(current, 1)?.effect.text).toContain("disruption on S1");
    expect(transitCueEffect(current, approaching())?.effect.text).toBe(
      "Get off at the next stop, Messe",
    );
  });

  it("tells rides without a trip id apart by their scheduled departure, not by the expected one", () => {
    const idOf = (next: Partial<TripLeg>) =>
      cueOf(changing(12, { tripId: undefined, scheduledStartTime: undefined, ...next }))?.cueId;
    expect(["08:50", "08:45"].map((time) => idOf({ scheduledStartTime: time }))).toEqual([
      "session-t1:transit:connection:U4:08:50",
      "session-t1:transit:connection:U4:08:45",
    ]);
    const later = idOf({ startTime: "2026-08-09T08:51:00Z" });
    expect(later).toBeDefined();
    expect(later).toBe(idOf({}));
  });

  it("leaves a cancelled connection to the news about it, and says nothing on foot or off the ride", () => {
    expect(cueOf(changing(6, { cancelled: true }))).toBeNull();
    expect(cueOf(changing(6), 2)).toBeNull();
    expect(cueOf(changing(6), 1, true)).toBeNull();
  });
});
