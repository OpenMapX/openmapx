import type { GroundMobileSession, VoiceCue } from "@openmapx/core/navigation";
import { describe, expect, it } from "vitest";
import { MAX_CUE_ID_LENGTH } from "../speech";
import { groundSessionFixture } from "../testing/groundFixture";
import {
  arrivalCueId,
  groundCueEffect,
  groundCueId,
  offRouteEpisodeId,
  statusCueEffect,
} from "./groundCue";

const FINGERPRINT = "route-abc";

function session(overrides: Partial<GroundMobileSession> = {}): GroundMobileSession {
  return groundSessionFixture({ status: "active", ...overrides });
}

function cue(overrides: Partial<VoiceCue> = {}): VoiceCue {
  return {
    key: "step-1:near",
    tier: "near",
    stepIndex: 1,
    distance: 200,
    step: {
      instruction: "Turn left onto Hauptstraße",
      verbalSuccinct: "Turn left",
      verbalPre: "Turn left onto Hauptstraße",
      verbalAlert: "Turn left now",
    } as never,
    ...overrides,
  };
}

describe("groundCueEffect", () => {
  it.each([
    ["en", "metric", "In 100 metres, Turn left now"],
    ["de", "metric", "In 100 Metern, Turn left now"],
    ["en", "imperial", "In 350 feet, Turn left now"],
    ["de", "imperial", "In 350 Fuß, Turn left now"],
  ] as const)("formats %s advance speech with %s units", (locale, units, expected) => {
    const built = groundCueEffect(session({ locale, units }), FINGERPRINT, cue({ distance: 100 }));
    expect(built?.effect.text).toBe(expected);
    expect(built?.effect.locale).toBe(locale);
  });

  it("drops the distance from an imminent cue", () => {
    const built = groundCueEffect(session(), FINGERPRINT, cue({ tier: "now" }));

    // By then the turn is right there; a distance would be noise.
    expect(built?.effect.text).toBe("Turn left onto Hauptstraße");
  });

  it("speaks imperial distances for an imperial session", () => {
    const built = groundCueEffect(
      session({ units: "imperial" }),
      FINGERPRINT,
      cue({ distance: 400 }),
    );

    expect(built?.effect.text).toBe("In 0.2 miles, Turn left now");
  });

  it("produces nothing for a step with no text", () => {
    expect(groundCueEffect(session(), FINGERPRINT, cue({ step: {} as never }))).toBeNull();
  });

  it("stays silent for an over-long instruction rather than throwing", () => {
    // A malformed step must cost one cue, not the whole committed batch.
    const step = { instruction: "x".repeat(600) };

    expect(groundCueEffect(session(), FINGERPRINT, cue({ step: step as never }))).toBeNull();
  });
});

describe("groundCueId", () => {
  it("is stable for the same session, route and cue", () => {
    expect(groundCueId("s1", FINGERPRINT, "step-1:near")).toBe(
      groundCueId("s1", FINGERPRINT, "step-1:near"),
    );
  });

  it("differs between sessions", () => {
    expect(groundCueId("s1", FINGERPRINT, "k")).not.toBe(groundCueId("s2", FINGERPRINT, "k"));
  });

  it("differs between routes, so a replacement reopens the cue namespace", () => {
    // Without this, a reroute onto a new road could find "turn left in 200
    // metres" already spoken and stay silent at the one turn the user did not
    // expect.
    expect(groundCueId("s1", "route-a", "k")).not.toBe(groundCueId("s1", "route-b", "k"));
  });

  it("differs between cues on one route", () => {
    expect(groundCueId("s1", FINGERPRINT, "step-1:near")).not.toBe(
      groundCueId("s1", FINGERPRINT, "step-1:now"),
    );
  });

  it("stays within the audio module's identifier bound", () => {
    const id = groundCueId("s".repeat(200), "f".repeat(200), "k".repeat(200));

    expect(id.length).toBeLessThanOrEqual(MAX_CUE_ID_LENGTH);
  });

  it("gives an off-route episode one identifier for its whole duration", () => {
    expect(offRouteEpisodeId("s1", FINGERPRINT, 1_000)).toBe(
      offRouteEpisodeId("s1", FINGERPRINT, 1_000),
    );
    // A later episode is a different event, and warrants a second warning.
    expect(offRouteEpisodeId("s1", FINGERPRINT, 1_000)).not.toBe(
      offRouteEpisodeId("s1", FINGERPRINT, 2_000),
    );
  });

  it("gives arrival exactly one identifier per route", () => {
    expect(arrivalCueId("s1", FINGERPRINT)).toBe(arrivalCueId("s1", FINGERPRINT));
  });
});

describe("statusCueEffect", () => {
  it.each([
    ["off-route", "en", "You are off the route"],
    ["off-route", "de", "Du bist von der Route abgekommen"],
  ] as const)("speaks the %s warning in %s", (kind, locale, expected) => {
    const effect = statusCueEffect(session({ locale }), "cue-1", kind);

    expect(effect?.text).toBe(expected);
    expect(effect?.locale).toBe(locale);
  });

  it("speaks arrival in both locales", () => {
    expect(statusCueEffect(session(), "cue-1", "arrival")?.text).toBeTruthy();
    expect(statusCueEffect(session({ locale: "de" }), "cue-1", "arrival")?.text).toBeTruthy();
  });

  it("carries the identifier it was given, so the ledger can dedupe it", () => {
    expect(statusCueEffect(session(), "cue-42", "off-route")?.cueId).toBe("cue-42");
  });
});

describe("cue exactly-once behaviour", () => {
  it("builds a different identifier after a route replacement", () => {
    const built = groundCueEffect(session(), FINGERPRINT, cue());

    const afterReplacement = groundCueEffect(session(), "route-xyz", cue());

    expect(afterReplacement?.cueId).not.toBe(built?.cueId);
  });
});

describe("references", () => {
  // Eastbound, ~143 m per vertex: a right turn at the second vertex.
  const p0: [number, number] = [8.68, 50.11];
  const p1: [number, number] = [8.682, 50.11];
  const p2: [number, number] = [8.684, 50.11];
  const turnStep = {
    instruction: "Turn right onto Main Street",
    verbalAlert: "Turn right onto Main Street.",
    distance: 143,
    duration: 20,
    coordinates: [p1, p2],
    maneuver: { type: "turn", modifier: "right" },
  };

  function withPackage(
    extra: Record<string, unknown>,
    mode: "driving" | "walking" = "driving",
  ): GroundMobileSession {
    const base = session();
    const startPackage = base.payload.startPackage;
    return {
      ...base,
      payload: {
        ...base.payload,
        startPackage: {
          ...startPackage,
          mode,
          route: {
            ...startPackage.route,
            distance: 286,
            geometry: [p0, p1, p2],
            steps: [
              { instruction: "Head east", distance: 143, duration: 20, coordinates: [p0, p1] },
              turnStep,
              { instruction: "Arrive", distance: 0, duration: 0, coordinates: [p2] },
            ],
          },
          ...extra,
        } as never,
      },
    };
  }

  const nearTurn = cue({ stepIndex: 1, distance: 100, step: turnStep as never });

  it("native near cue names the traffic light from the package", () => {
    const built = groundCueEffect(
      withPackage({ signalsAlong: [60, 135], signalSpans: [{ from: 0, to: 286 }] }),
      FINGERPRINT,
      nearTurn,
    );
    expect(built?.effect.text).toBe("At the second traffic light, turn right onto Main Street.");
  });

  it("native near cue names the landmark from the package", () => {
    const built = groundCueEffect(
      withPackage({ landmarkReferences: [{ stepIndex: 1, category: "pharmacy" }] }),
      FINGERPRINT,
      nearTurn,
    );
    expect(built?.effect.text).toBe("At the pharmacy, turn right onto Main Street.");
  });

  it("a native cue without package references stays plain", () => {
    const built = groundCueEffect(withPackage({}), FINGERPRINT, nearTurn);
    expect(built?.effect.text).toBe("In 100 metres, Turn right onto Main Street.");
  });

  it("a walking session never gets references", () => {
    const built = groundCueEffect(
      withPackage({ signalsAlong: [60, 135], signalSpans: [{ from: 0, to: 286 }] }, "walking"),
      FINGERPRINT,
      nearTurn,
    );
    expect(built?.effect.text).toBe("In 100 metres, Turn right onto Main Street.");
  });
});
