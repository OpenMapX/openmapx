import {
  type MobileNavigationSession,
  parseMobileSession,
  type TransitMobileSession,
} from "@openmapx/core/navigation";
import { describe, expect, it } from "vitest";
import { ALIGHT_LEAD_MS, computeAlightAlert } from "../alerts/AlightAlertPolicy";
import { alightAlertCopy } from "../alerts/alightAlertCopy";
import type { WalkRepairRoute } from "../processor";
import type { SessionMutation } from "../sessionStore";
import { transitFullSnapshot } from "../snapshots/transitSnapshot";
import { nth } from "../testing/nth";
import {
  FIXTURE_TOKEN,
  transitItineraryFixture,
  transitSessionFixture,
  transitStartPackageFixture,
} from "../testing/transitFixture";
import { TransitNavigationProcessor } from "./TransitNavigationProcessor";

const NOW = new Date("2026-08-09T08:05:00Z").getTime();

function session(overrides: Partial<TransitMobileSession> = {}): TransitMobileSession {
  return transitSessionFixture({
    startedAtMs: NOW - 5 * 60_000,
    updatedAtMs: NOW,
    expiresAtMs: NOW + 12 * 60 * 60_000,
    ...overrides,
  });
}

const processor = () => new TransitNavigationProcessor();

describe("TransitNavigationProcessor.prepare", () => {
  it("prepares a valid captured package", () => {
    const result = processor().prepare(transitStartPackageFixture() as never, {
      sessionId: "session-t1",
      nowMs: NOW,
      permissionMode: "background",
    });

    expect(result.ok).toBe(true);
  });

  it("refuses a trip that never boards anything", () => {
    const walkOnly = transitStartPackageFixture({
      itinerary: {
        legs: [
          {
            mode: "walking",
            from: { stopId: "a", name: "A", lat: 50.11, lng: 8.68 },
            to: { stopId: "b", name: "B", lat: 50.12, lng: 8.69 },
          },
        ],
      },
      captures: [],
    });

    expect(
      processor().prepare(walkOnly as never, {
        sessionId: "s",
        nowMs: NOW,
        permissionMode: "background",
      }),
    ).toEqual({ ok: false, code: "no-transit-leg" });
  });
});

it("keeps the previous itinerary if the refreshed snapshot exceeds the UTF-8 budget", () => {
  const active = session();
  active.payload.refresh = { status: "in-flight", generation: 4, requestId: "r1", attempts: 1 };
  const mutation = processor().applyRefresh(
    active,
    {
      ok: true,
      generation: 4,
      requestId: "r1",
      itinerary: { ...active.payload.startPackage.itinerary, extra: "東".repeat(2800000) },
      journeys: {},
    },
    NOW,
  );
  const next = mutation?.session as TransitMobileSession;
  expect(next.payload.startPackage.itinerary.extra === undefined).toBe(true);
  expect(next.payload.navigationDataRevision).toEqual(active.payload.navigationDataRevision);
});

it.each([true, false])(
  "prompts once to board a cancelled ride that runs after all, with voice %s",
  (voiceEnabled) => {
    const waiting = session();
    const { startPackage, tickState } = waiting.payload;
    const { itinerary } = startPackage;
    const legs = itinerary.legs as Array<Record<string, unknown>>;
    startPackage.settings.voiceEnabled = voiceEnabled;
    startPackage.itinerary = {
      ...itinerary,
      legs: legs.map((leg, index) => (index === 1 ? { ...leg, cancelled: true } : leg)),
    };
    waiting.payload.tickState = { ...tickState, currentLegIndex: 1, phase: "waiting-to-board" };
    waiting.payload.refresh = { status: "in-flight", generation: 4, requestId: "r1", attempts: 1 };
    const speech = (mutation: SessionMutation | null) =>
      (mutation?.effects ?? []).flatMap((e) => (e.kind === "speak" ? [e.text] : []));
    expect(speech(processor().processFixes(waiting, [], NOW))).toEqual(
      voiceEnabled ? ["S1 is canceled"] : [],
    );

    const refreshed = processor().applyRefresh(
      waiting,
      {
        ok: true,
        generation: 4,
        requestId: "r1",
        itinerary,
        journeys: {},
      },
      NOW,
    );

    expect(speech(refreshed)).toEqual(
      voiceEnabled ? ["Board the S1 towards Wiesbaden on platform 3"] : [],
    );
    const next = refreshed?.session as TransitMobileSession;
    next.payload.startPackage.settings.voiceEnabled = true;
    expect(speech(processor().processFixes(next, [], NOW))).toEqual([]);
  },
);

it("tells of a missed connection as soon as an update brings the delay, and only then", () => {
  const riding = session();
  const { itinerary } = transitStartPackageFixture();
  const [walk, ride, last] = itinerary.legs;
  if (!walk || !ride || !last) throw new Error("no legs");
  const next = {
    ...ride,
    tripId: "trip-2",
    route: { shortName: "U4" },
    startTime: "2026-08-09T08:50:00Z",
  };
  const delayed = { ...ride, endTime: "2026-08-09T08:46:00Z" };
  riding.payload.startPackage.itinerary = { ...itinerary, legs: [walk, ride, last, next] };
  riding.payload.tickState = { ...riding.payload.tickState, currentLegIndex: 1, phase: "riding" };
  riding.payload.refresh = { status: "in-flight", generation: 4, requestId: "r1", attempts: 1 };
  const answer = { ok: true as const, generation: 4, requestId: "r1", journeys: {} };
  const speech = (mutation: SessionMutation | null) =>
    (mutation?.effects ?? []).flatMap((e) => (e.kind === "speak" ? [e.text] : []));

  const updated = processor().applyRefresh(
    riding,
    { ...answer, itinerary: { ...itinerary, legs: [walk, delayed, last, next] } },
    NOW,
  );
  expect(speech(updated)).toEqual(["You may miss your connection to U4."]);
  expect(
    speech(processor().processFixes(updated?.session as TransitMobileSession, [], NOW)),
  ).toEqual([]);
});

it("prompts again when the ride just announced is cancelled and then runs after all", () => {
  const { itinerary } = transitStartPackageFixture();
  const cancelled = {
    ...itinerary,
    legs: itinerary.legs.map((leg, index) => (index === 1 ? { ...leg, cancelled: true } : leg)),
  };
  let current = session();
  current.payload.tickState = {
    ...current.payload.tickState,
    currentLegIndex: 1,
    phase: "waiting-to-board",
  };
  let nowMs = NOW;
  /** Takes the step as an app that has just been started again, and lists the prompts. */
  const step = (take: (current: TransitMobileSession) => SessionMutation | null) => {
    nowMs += 10_000;
    const mutation = take(current);
    const stored = parseMobileSession(JSON.stringify(mutation?.session));
    if (!stored.ok || stored.session.kind !== "transit") throw new Error("not stored");
    current = stored.session;
    return (mutation?.effects ?? []).flatMap((e) => (e.kind === "speak" ? [e] : []));
  };
  const stops = nth(transitStartPackageFixture().captures, 0).stops;
  const refresh = (next: typeof itinerary, skip?: "boarding" | "alighting" | "all" | "none") =>
    step((before) => {
      before.payload.refresh = { status: "in-flight", generation: 4, requestId: "r", attempts: 1 };
      return processor().applyRefresh(
        before,
        {
          ok: true,
          generation: 4,
          requestId: "r",
          itinerary: next,
          journeys:
            skip === undefined
              ? {}
              : {
                  "trip-1": stops.map((stop, i) => ({
                    ...stop,
                    canceled:
                      skip === "all" ||
                      (skip === "boarding" && i === 0) ||
                      (skip === "alighting" && i === stops.length - 1),
                  })),
                },
        },
        nowMs,
      );
    });
  const act = (type: "board" | "undo") =>
    step((before) => {
      const mutation = processor().transitAction(before, { type, legIndex: 1 }, nowMs);
      return "ok" in mutation ? null : mutation;
    });

  const [first] = step((before) => processor().processFixes(before, [], nowMs));
  expect(first?.text).toBe("Board the S1 towards Wiesbaden on platform 3");
  expect(refresh(itinerary)).toEqual([]);
  // Every stop was canceled with the ride. Its reinstatement can arrive
  // before the next successful stop lookup.
  expect(refresh(cancelled, "all")).toEqual([]);
  const [second] = refresh(itinerary);
  expect(second?.text).toBe(first?.text);
  // The speech module says each identifier only once.
  expect(second?.cueId).not.toBe(first?.cueId);

  expect(refresh(itinerary)).toEqual([]);
  expect(refresh(itinerary, "boarding").map((e) => e.text)).toEqual(["S1 skips Hauptbahnhof"]);
  expect(refresh(itinerary, "boarding")).toEqual([]);
  const newer = { ...itinerary, refreshedAt: new Date(nowMs).toISOString() };
  expect(refresh(newer)).toEqual([]);
  expect(current.payload.startPackage.itinerary.refreshedAt).toBe(newer.refreshedAt);
  expect(refresh(newer, "none").map((e) => e.text)).toEqual([first?.text]);
  expect(refresh(itinerary, "none")).toEqual([]);
  expect([act("board"), act("undo")]).toEqual([[], []]);
  expect(refresh(itinerary, "alighting").map((e) => e.text)).toEqual(["S1 skips Messe"]);
  expect(act("board")).toEqual([]);
  expect(refresh(itinerary, "alighting")).toEqual([]);
});

it("warns about a skipped stop ahead on refresh, once even if the next tick has no fix", () => {
  const access = session();
  const { itinerary, captures } = access.payload.startPackage;
  access.payload.refresh = { status: "in-flight", generation: 1, requestId: "r", attempts: 1 };
  const refreshed = processor().applyRefresh(
    access,
    {
      ok: true,
      generation: 1,
      requestId: "r",
      itinerary,
      journeys: {
        "trip-1": nth(captures, 0).stops.map((stop, i) => ({ ...stop, canceled: i === 0 })),
      },
    },
    NOW,
  );
  const speech = (mutation: SessionMutation | null) =>
    (mutation?.effects ?? []).flatMap((e) => (e.kind === "speak" ? [e.text] : []));
  expect(speech(refreshed)).toEqual(["S1 skips Hauptbahnhof"]);
  const updated = refreshed?.session as TransitMobileSession;
  expect(speech(processor().processFixes(updated, [], NOW))).toEqual([]);
  updated.cueLedger.spoken = [];
  expect(speech(processor().processFixes(updated, [], NOW))).toEqual(["S1 skips Hauptbahnhof"]);
});

describe("TransitNavigationProcessor.replace", () => {
  const replacement = () =>
    transitStartPackageFixture({
      itineraryFingerprint: "it-replacement-3",
      itinerary: { ...transitStartPackageFixture().itinerary, refreshToken: "tok_replacement" },
    });

  it("adopts the new itinerary and its own token", () => {
    const previous = session();
    previous.payload.tickState.currentLegIndex = 1;
    previous.payload.tickState.phase = "riding";
    previous.payload.confidence = "stale";
    previous.payload.progress = { currentLegIndex: 1, stale: true };
    previous.payload.refresh = { status: "in-flight", generation: 4, requestId: "r1", attempts: 1 };
    previous.lastAcceptedFix = { coords: [8.7, 50.11], accuracy: 5, timestampMs: NOW };
    const outcome = processor().replace(previous, replacement(), NOW);
    const next = (outcome as { session: TransitMobileSession }).session;

    expect(next.payload.startPackage.itineraryFingerprint).toBe("it-replacement-3");
    // The old token belongs to the journey that produced it and is useless
    // against a different one.
    expect(next.payload.refreshToken).toBe("tok_replacement");
    expect(next.payload.refreshToken).not.toBe(FIXTURE_TOKEN);
    expect(next.payload.tickState.currentLegIndex).toBe(0);
    expect(next.payload.tickState.phase).toBe("walking");
    expect(next.payload.confidence).toBe("gps");
    expect(next.payload.progress).toBeNull();
    expect(next.payload.refresh).toMatchObject({ generation: 5, status: "ready" });
    // Older positions must not follow the last one, whatever the itinerary.
    expect(next.lastAcceptedFix).toEqual(previous.lastAcceptedFix);
  });

  it("cancels superseded alerts before scheduling anything new", () => {
    // An alighting alert for a train the rider is no longer on is worse than
    // no alert at all.
    const outcome = processor().replace(session(), replacement(), NOW) as {
      effects: Array<{ kind: string }>;
    };

    const kinds = outcome.effects.map((effect) => effect.kind);
    expect(kinds.indexOf("cancel-session-alerts")).toBeGreaterThanOrEqual(0);
    expect(kinds.indexOf("reconcile-alerts")).toBeGreaterThanOrEqual(0);
    expect(kinds.indexOf("cancel-session-alerts")).toBeLessThan(kinds.indexOf("reconcile-alerts"));
    expect(kinds).toContain("publish-snapshot");
  });

  it.each(["arrived", "stopped", "expired", "error"] as const)(
    "refuses a replacement after a %s session",
    (status) => {
      expect(processor().replace(session({ status }), replacement(), NOW)).toEqual({
        ok: false,
        code: "not-active",
      });
    },
  );

  it.each([
    ["nothing", undefined],
    ["a partial itinerary", { kind: "transit" }],
    ["a token-only update", { refreshToken: "tok_new" }],
  ])("refuses %s", (_label, value) => {
    expect(processor().replace(session(), value, NOW)).toEqual({
      ok: false,
      code: "invalid-package",
    });
  });
});

// The page dates the stops it captures by the phone's clock, the server its itineraries by its own.
describe.each([
  ["ahead of", 45_000],
  ["behind", -45_000],
])("a phone's clock %s the server's", (_label, skewMs) => {
  const at = (time: string) => `2026-08-09T${time}Z`;

  function itinerary(arrival: string, dated: { plannedAt?: string; refreshedAt?: string }) {
    const planned = { ...transitItineraryFixture(), ...dated };
    nth(planned.legs, 1).endTime = at(arrival);
    return planned;
  }

  function stops(arrival: string) {
    return nth(transitStartPackageFixture().captures, 0).stops.map((stop) =>
      stop.stopId === "stop-d" ? { ...stop, expectedArrival: at(arrival) } : stop,
    );
  }

  /** Planned at 08:05:00 with an arrival at 08:40, its stops captured 10 s later with 08:50. */
  function captured() {
    const startPackage = transitStartPackageFixture({
      itinerary: itinerary("08:40:00", { plannedAt: at("08:05:00") }),
    });
    Object.assign(nth(startPackage.captures, 0), {
      capturedAtMs: NOW + 10_000 + skewMs,
      stops: stops("08:50:00"),
    });
    return startPackage;
  }

  function sessionOf(outcome: object | null): TransitMobileSession {
    const next = (outcome as { session?: TransitMobileSession } | null)?.session;
    if (!next) throw new Error("refused");
    return next;
  }

  function refreshed(
    current: TransitMobileSession,
    answer: { itinerary: unknown; journeys: Record<string, unknown[]>; capturesOnly?: boolean },
  ) {
    const request = { generation: 1, requestId: "r1" };
    current.payload.refresh = { status: "in-flight", attempts: 0, ...request };
    return sessionOf(
      processor().applyRefresh(current, { ok: true, ...request, ...answer }, NOW + 30_000 + skewMs),
    );
  }

  /** The arrival the get-off reminder of the ride goes by. */
  function arrival(current: TransitMobileSession) {
    const riding = structuredClone(current);
    Object.assign(riding.payload.tickState, { currentLegIndex: 1, phase: "riding" });
    const alert = computeAlightAlert(riding, NOW, alightAlertCopy("en"));
    return new Date((alert?.triggerAtMs ?? 0) + ALIGHT_LEAD_MS).toISOString();
  }

  it.each([
    [
      "the first capture",
      () =>
        processor().prepare(captured() as never, {
          sessionId: "session-t1",
          nowMs: NOW + skewMs,
          permissionMode: "background",
        }),
    ],
    ["a replaced journey", () => processor().replace(session(), captured(), NOW + skewMs)],
  ])("does not decide which arrival is the newest after %s", (_start, start) => {
    const started = sessionOf(start());
    expect(arrival(started)).toBe("2026-08-09T08:50:00.000Z");

    // The next itinerary comes without the stops, whose request failed.
    const renewed = refreshed(started, {
      itinerary: itinerary("08:41:00", { refreshedAt: at("08:05:30") }),
      journeys: {},
    });
    expect(arrival(renewed)).toBe("2026-08-09T08:41:00.000Z");

    // Then the stops are renewed alone, without a token for the itinerary.
    const stopsOnly = refreshed(renewed, {
      itinerary: renewed.payload.startPackage.itinerary,
      journeys: { "trip-1": stops("08:46:00") },
      capturesOnly: true,
    });
    expect(arrival(stopsOnly)).toBe("2026-08-09T08:46:00.000Z");
  });
});

describe("TransitNavigationProcessor.onConnectivityRestored", () => {
  it("refreshes when only the live data went stale", () => {
    const stale = session();
    stale.payload.refresh = { status: "ready", outdated: true, generation: 3, attempts: 1 };

    const mutation = processor().onConnectivityRestored(stale, NOW);

    expect(mutation.effects).toEqual([
      { kind: "request-transit-refresh", requestId: expect.any(String) },
    ]);
    expect((mutation.session as TransitMobileSession).payload.refresh.generation).toBe(4);
  });

  it("refreshes captured journeys after reconnecting without an itinerary token", () => {
    const tokenless = session();
    tokenless.payload.refreshToken = null;
    tokenless.payload.refresh = { status: "ready", outdated: true, generation: 1, attempts: 0 };

    expect(processor().onConnectivityRestored(tokenless, NOW).effects).toEqual([
      { kind: "request-transit-refresh", requestId: expect.any(String) },
    ]);
  });

  it("asks for a refresh that fell due during the outage", () => {
    const current = session();
    current.payload.refresh = {
      status: "ready",
      generation: 1,
      attempts: 0,
      nextAttemptAtMs: NOW - 1,
    };

    expect(processor().onConnectivityRestored(current, NOW).effects).toEqual([
      { kind: "request-transit-refresh", requestId: expect.any(String) },
    ]);
  });

  it("leaves a refresh that is not yet due to its time", () => {
    const current = session();
    current.payload.refresh = {
      status: "ready",
      generation: 1,
      attempts: 0,
      nextAttemptAtMs: NOW + 10_000,
    };

    expect(processor().onConnectivityRestored(current, NOW).effects).toBeUndefined();
  });

  it.each(["in-flight", "broken"] as const)(
    "does nothing on reconnect when refresh is %s",
    (status) => {
      const current = session();
      current.payload.refresh = { status, generation: 1, attempts: 0 };

      expect(processor().onConnectivityRestored(current, NOW).effects).toBeUndefined();
    },
  );

  it("shows old times as such from the outage until the next answer", () => {
    const shown = (current: MobileNavigationSession) =>
      transitFullSnapshot(current as TransitMobileSession).liveStatus.refresh;
    const p = processor();
    const live = session();
    live.payload.refresh = { status: "ready", generation: 1, attempts: 0 };
    expect(shown(live)).toBe("ready");

    const lost = p.onConnectivityLost(live, NOW).session as TransitMobileSession;
    expect(lost).toMatchObject({ connectivity: "offline", revision: live.revision + 1 });
    expect(shown(lost)).toBe("stale");
    expect(parseMobileSession(JSON.stringify(lost)).ok).toBe(true);

    const asking = p.onConnectivityRestored(lost, NOW).session as TransitMobileSession;
    expect(asking.payload.refresh.status).toBe("in-flight");
    expect(shown(asking)).toBe("stale");
    const unanswered = p.applyRefresh(
      asking,
      {
        ok: false,
        failure: "retryable",
        requestId: asking.payload.refresh.requestId ?? "",
        generation: asking.payload.refresh.generation,
      },
      NOW,
    );
    expect(unanswered && shown(unanswered.session)).toBe("stale");
  });

  const answer = { ok: true, itinerary: transitItineraryFixture(), journeys: {} } as const;
  it.each([
    ["a failure", { ok: false, failure: "retryable" } as const, "stale"],
    ["an answer the server calls old", { ...answer, isStale: true }, "stale"],
    ["an answer", answer, "ready"],
  ])("shows after %s whether the times are live", (_label, outcome, shown) => {
    const asking = session();
    const request = { generation: 4, requestId: "r1" };
    asking.payload.refresh = { status: "in-flight", attempts: 0, ...request };
    const mutation = processor().applyRefresh(asking, { ...outcome, ...request }, NOW);
    const { liveStatus } = transitFullSnapshot(mutation?.session as TransitMobileSession);
    // The handle is good for the next try all the same.
    expect(liveStatus).toEqual({ refresh: shown, itineraryLive: true });
  });

  it("does not call an answer live that comes after the connection was lost", () => {
    const p = processor();
    const asking = session();
    asking.payload.refresh = { status: "in-flight", generation: 1, requestId: "r1", attempts: 0 };
    const lost = p.onConnectivityLost(asking, NOW).session as TransitMobileSession;
    const answered = p.applyRefresh(
      lost,
      {
        ok: true,
        requestId: "r1",
        generation: 1,
        itinerary: { ...transitItineraryFixture(), refreshToken: "rotated" },
        journeys: {},
      },
      NOW,
    )?.session as TransitMobileSession;
    expect(answered.payload).toMatchObject({
      refreshToken: "rotated",
      refresh: { status: "ready", outdated: true },
    });

    const replaced = p.replace(lost, transitStartPackageFixture(), NOW) as SessionMutation;
    expect((replaced.session as TransitMobileSession).payload.refresh.outdated).toBe(true);
  });

  it("gives up a token that no longer works, and shows the times as old until its stops answer", () => {
    const current = session();
    current.payload.refresh = { status: "broken", generation: 2, attempts: 3 };

    const given = processor().processFixes(current, [], NOW).session as TransitMobileSession;

    expect(given.payload.refreshToken).toBeNull();
    expect(transitFullSnapshot(given).liveStatus).toMatchObject({
      refresh: "stale",
      itineraryLive: false,
    });
    const polling = processor().processFixes(given, [], NOW + 60_000);
    expect(polling.effects).toContainEqual(
      expect.objectContaining({ kind: "request-transit-refresh" }),
    );
  });

  it("calls nothing old on a trip that has no live data", () => {
    const planned = session();
    planned.payload.refreshToken = null;
    planned.payload.startPackage.captures = [];
    const { session: lost } = processor().onConnectivityLost(planned, NOW);
    expect((lost as TransitMobileSession).payload.refresh).toEqual(planned.payload.refresh);
  });

  it("records connectivity as online on the committed revision", () => {
    const stale = session({ connectivity: "offline" });
    stale.payload.refresh = { status: "ready", outdated: true, generation: 1, attempts: 0 };

    const mutation = processor().onConnectivityRestored(stale, NOW);

    expect(mutation.session.connectivity).toBe("online");
    expect(mutation.session.revision).toBe(stale.revision + 1);
  });
});

describe("TransitNavigationProcessor.repairTransitWalk", () => {
  // Ends at the first leg's target stop; steps use the core `Route` shape the page sends.
  const walkRoute = (step: Record<string, unknown> = {}): WalkRepairRoute => ({
    mode: "walking",
    distance: 120,
    duration: 90,
    geometry: [
      [8.679, 50.11],
      [8.68, 50.11],
    ],
    steps: [
      {
        instruction: "Turn left onto Main Street",
        maneuver: { type: "turn", modifier: "left" },
        distance: 120,
        duration: 90,
        coordinates: [
          [8.679, 50.11],
          [8.68, 50.11],
        ],
        ...step,
      },
    ],
  });

  it("copies a walking route's checked steps into the walking leg", () => {
    const before = session();
    const outcome = processor().repairTransitWalk(before, 0, walkRoute(), NOW);
    if ("ok" in outcome) throw new Error(`refused: ${outcome.code}`);
    const legsOf = ({ payload }: TransitMobileSession) =>
      (payload.startPackage.itinerary as { legs: Array<{ steps?: unknown[] }> }).legs;
    const [walk, ...rides] = legsOf(outcome.session as TransitMobileSession);

    expect(rides).toEqual(legsOf(before).slice(1));
    expect(walk?.steps).toEqual([
      expect.objectContaining({
        instruction: "LEFT",
        instructionText: "Turn left onto Main Street",
        coordinates: [
          [8.679, 50.11],
          [8.68, 50.11],
        ],
        distanceMeters: 120,
        durationSeconds: 90,
      }),
    ]);
  });

  it.each([
    ["no coordinates", { coordinates: undefined }],
    ["positions that are not coordinates", { coordinates: [["8.68", "50.11"]] }],
    ["no distance", { distance: undefined }],
    ["no duration", { duration: undefined }],
    ["no instruction", { instruction: undefined }],
    ["a maneuver without a type", { maneuver: { modifier: "left" } }],
  ])("refuses a walking route whose step has %s", (_shape, step) => {
    expect(processor().repairTransitWalk(session(), 0, walkRoute(step), NOW)).toEqual({
      ok: false,
      code: "invalid-route",
    });
  });
});

describe("TransitNavigationProcessor.processFixes", () => {
  it("keeps the selected journey after a departure timeout", () => {
    const missed = session();
    missed.payload.tickState.currentLegIndex = 1;
    missed.payload.tickState.phase = "waiting-to-board";
    const mutation = processor().processFixes(
      missed,
      [],
      new Date("2026-08-09T09:30:00Z").getTime(),
    );
    expect(
      (mutation.session as TransitMobileSession).payload.startPackage.itineraryFingerprint,
    ).toBe(missed.payload.startPackage.itineraryFingerprint);
    expect((mutation.session as TransitMobileSession).payload.tickState.phase).toBe(
      "waiting-to-board",
    );
    expect((mutation.effects ?? []).every((e) => e.kind !== "request-reroute")).toBe(true);
  });
});

it("keeps hosted sessions parseable across repeated capture timeouts", () => {
  const p = processor();
  let current = session();
  current.payload.refreshToken = null;
  current.payload.refresh = { status: "broken", generation: 0, attempts: 3, ambiguousAttempts: 3 };
  for (let i = 0; i < 80; i++) {
    const at = NOW + i * 400_000;
    current = p.processFixes(current, [], at).session as TransitMobileSession;
    expect(current.payload.refresh.status).toBe("in-flight");
    current = p.processFixes(current, [], at + 21_000).session as TransitMobileSession;
    expect(parseMobileSession(JSON.stringify(current)).ok).toBe(true);
  }
});
it("stops capture polling once the server refused this build's protocol", () => {
  const p = processor();
  const current = session();
  current.payload.refreshToken = null;
  current.payload.refresh = { status: "ready", outdated: true, generation: 0, attempts: 0 };
  // The refusal arrives while this process already runs the session.
  const ticked = p.processFixes(current, [], NOW).session as TransitMobileSession;
  ticked.payload.refresh = { status: "broken", generation: 0, attempts: 0, updateRequired: true };
  const mutation = p.processFixes(ticked, [], NOW + 1_000);
  const next = mutation.session as TransitMobileSession;
  expect(next.payload.refresh).toMatchObject({ status: "broken", updateRequired: true });
  expect(mutation.effects?.some((e) => e.kind === "request-transit-refresh")).toBe(false);
  expect(parseMobileSession(JSON.stringify(next)).ok).toBe(true);
});
it("tries live times again once after a restart, since only a restarted app can be updated", () => {
  const current = session();
  current.payload.refreshToken = null;
  current.payload.refresh = { status: "broken", generation: 3, attempts: 2, updateRequired: true };

  const mutation = processor().processFixes(current, [], NOW);

  const next = mutation.session as TransitMobileSession;
  expect(next.payload.refresh.updateRequired).toBeUndefined();
  expect(next.payload.refresh.status).toBe("in-flight");
  expect(mutation.effects?.some((e) => e.kind === "request-transit-refresh")).toBe(true);
  expect(current.payload.refresh.updateRequired).toBe(true);
});
it("keeps the token that a refused protocol did not spend for the try after an update", () => {
  const current = session();
  current.payload.refresh = { status: "in-flight", generation: 4, requestId: "r1", attempts: 0 };
  const p = processor();
  const refused = p.applyRefresh(
    current,
    {
      ok: false,
      failure: "update-required",
      requestId: "r1",
      generation: 4,
    },
    NOW,
  )?.session as TransitMobileSession;
  expect(refused.payload.refreshToken).toBe(FIXTURE_TOKEN);

  // Nothing is asked for until then, however long the ride goes on.
  p.processFixes(refused, [], NOW + 1_000);
  const later = p.processFixes(refused, [], NOW + 600_000);
  expect(later.effects?.some((e) => e.kind === "request-transit-refresh")).toBe(false);
  expect((later.session as TransitMobileSession).payload.refreshToken).toBe(FIXTURE_TOKEN);

  const updated = processor().processFixes(refused, [], NOW + 700_000);
  expect(updated.effects?.some((e) => e.kind === "request-transit-refresh")).toBe(true);
});
it("does not poll completed captures on the final walking leg", () => {
  const current = session();
  current.payload.refreshToken = null;
  current.payload.tickState.currentLegIndex = 2;
  current.payload.refresh = { status: "ready", outdated: true, generation: 0, attempts: 0 };
  expect(
    processor()
      .processFixes(current, [], NOW)
      .effects?.some((e) => e.kind === "request-transit-refresh"),
  ).toBe(false);
  expect(processor().onConnectivityRestored(current, NOW).effects).toBeUndefined();
});
