import type { TransitMobileSession, TransitNavigationEvent } from "@openmapx/core/navigation";
import type { ServiceAlert, TripLeg } from "@openmapx/mobility-core/transit";
import { describe, expect, it } from "vitest";
import { MAX_CUE_ID_LENGTH } from "../speech";
import { nth } from "../testing/nth";
import { transitSessionFixture } from "../testing/transitFixture";
import {
  boundedName,
  transitAlertCueEffect,
  transitBoardCueEffect,
  transitCueEffect,
  transitCueId,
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

describe("transitBoardCueEffect", () => {
  const waitingFor = (currentLegIndex: number) => ({
    currentLegIndex,
    legEnteredAtMs: 0,
    phase: "waiting-to-board" as const,
  });

  it("announces boarding with the line, destination and platform", () => {
    const cue = transitBoardCueEffect(session(), waitingFor(1));

    expect(cue?.effect.text).toBe("Board the S1 towards Wiesbaden on platform 3");
    expect(cue?.effect.wait).toBeUndefined();
  });

  it("takes the itinerary's platform when the feed has none, and names none without either", () => {
    const noPlatform = session();
    nth(nth(noPlatform.payload.startPackage.captures, 0).stops, 0).platform = undefined;

    const text = () => transitBoardCueEffect(noPlatform, waitingFor(1))?.effect.text;
    expect(text()).toBe("Board the S1 towards Wiesbaden on platform 3");

    nth(legsOf(noPlatform), 1).from.platformCode = undefined;
    expect(text()).toBe("Board the S1 towards Wiesbaden");
  });

  it("says nothing rather than half a sentence when a name is missing", () => {
    const nameless = session();
    nth(legsOf(nameless), 1).route = undefined;

    // "Board the" is worse than silence.
    expect(transitBoardCueEffect(nameless, waitingFor(1))).toBeNull();
  });

  it("says nothing for a walk or a leg that does not exist", () => {
    expect(transitBoardCueEffect(session(), waitingFor(0))).toBeNull();
    expect(transitBoardCueEffect(session(), waitingFor(9))).toBeNull();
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
