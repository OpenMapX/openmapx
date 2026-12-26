import { describe, expect, it } from "vitest";
import {
  appendToLedger,
  isMobileSessionExpired,
  MOBILE_NAVIGATION_SESSION_MAX_AGE_MS,
  MOBILE_SESSION_LEDGER_LIMIT,
  parseMobileSession,
  parseMobileSessionState,
  redactSessionForDiagnostics,
} from "./mobileSession";
import { navOptionsForMode } from "./options";
import { processFix } from "./processFix";
import type { NavTickState } from "./types";

const NOW = 1_700_000_000_000;
const SECRET_TOKEN = "rotating-refresh-token-xyz";

function line(index: number): [number, number] {
  return [8.6 + index / 100_000, 50.1 + index / 100_000];
}

function groundSession(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 3,
    kind: "ground",
    sessionId: "s-1",
    revision: 1,
    status: "active",
    startedAtMs: NOW,
    updatedAtMs: NOW,
    expiresAtMs: NOW + MOBILE_NAVIGATION_SESSION_MAX_AGE_MS,
    locale: "en",
    units: "metric",
    connectivity: "online",
    permissionMode: "background",
    cueLedger: { spoken: [], events: [] },
    payload: {
      startPackage: {
        kind: "ground",
        route: {
          distance: 100,
          duration: 60,
          geometry: [line(0), line(1)],
          steps: [],
          mode: "driving",
        },
        alternatives: [],
        mode: "driving",
        destinationWaypoints: [line(1)],
        routeSelectionIntent: "automatic",
        routeOptions: {},
        locale: "en",
        units: "metric",
        settings: {
          voiceEnabled: true,
          keepScreenOn: true,
          voiceTiming: "normal",
          speedCameraAlerts: true,
          incidentAlerts: true,
          avoidIncidents: true,
          fasterRoutes: true,
          autoSwitchFasterRoutes: false,
        },
      },
      tickState: { offRouteScore: 0, lastRerouteAtMs: null, rerouteBackoffMs: 0, spokenCues: [] },
      progress: null,
      weakGps: false,
      offRoute: false,
      coasting: false,
      currentSpeedLimit: null,
      reroute: { status: "idle", attempts: 0 },
    },
    ...overrides,
  };
}

function transitSession(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 3,
    kind: "transit",
    sessionId: "s-2",
    revision: 3,
    status: "active",
    startedAtMs: NOW,
    updatedAtMs: NOW + 1_000,
    expiresAtMs: NOW + MOBILE_NAVIGATION_SESSION_MAX_AGE_MS,
    locale: "de",
    units: "metric",
    connectivity: "offline",
    permissionMode: "background",
    cueLedger: { spoken: ["c1"], events: ["e1"] },
    payload: {
      startPackage: {
        kind: "transit",
        itinerary: { legs: [] },
        captures: [],
        locale: "de",
        units: "metric",
        settings: { voiceEnabled: true, keepScreenOn: false, alightAlertsEnabled: true },
        itineraryFingerprint: "fp-1",
      },
      tickState: {
        currentLegIndex: 0,
        currentWalkStepIndex: 0,
        phase: "walking",
        legEnteredAtMs: NOW,
        spokenCueIds: [],
        emittedEventIds: [],
      },
      progress: null,
      confidence: "gps",
      refreshToken: SECRET_TOKEN,
      refresh: { status: "ready", generation: 1, attempts: 0 },
    },
    ...overrides,
  };
}

describe("round trip", () => {
  it("rejects inline scheduling state in a transit payload", () => {
    const source = transitSession();
    Object.assign(source.payload as object, { scheduledAlerts: [] });
    expect(parseMobileSession(source).ok).toBe(false);
  });

  it("keeps speed evidence through a persisted ground-session round trip", () => {
    const source = groundSession();
    const payload = source.payload as { tickState: NavTickState };
    const route = {
      distance: 1000,
      duration: 100,
      mode: "driving" as const,
      legs: [],
      steps: [],
      geometry: [
        [0, 0],
        [0.01, 0],
      ] as [number, number][],
    };
    const options = navOptionsForMode("driving");
    const first = processFix(
      route,
      { coords: [0.002, 0], accuracy: 20, speed: 30, timestampMs: NOW },
      payload.tickState,
      options,
    );
    payload.tickState = first.nextState;
    const restored = parseMobileSession(JSON.stringify(source));
    if (!restored.ok || restored.session.kind !== "ground")
      throw new Error("expected ground session");
    const fix = { coords: [0.00227, 0] as [number, number], accuracy: 20, timestampMs: NOW + 1000 };
    const uninterrupted = processFix(route, fix, first.nextState, options);
    const resumed = processFix(
      route,
      fix,
      restored.session.payload.tickState as NavTickState,
      options,
    );
    expect(resumed.progress?.speedMps).toBeCloseTo(30, 0);
    expect(resumed).toEqual(uninterrupted);
  });

  it("rejects malformed persisted speed-estimator statistics", () => {
    const source = groundSession();
    const payload = source.payload as { tickState: Record<string, unknown> };
    payload.tickState.speedEstimate = { weight: -1, timestampMs: NOW };
    expect(parseMobileSession(source).ok).toBe(false);
  });

  it("deep-copies mutable arrays so storage and caller cannot share state", () => {
    const source = groundSession({ cueLedger: { spoken: ["a"], events: [] } });
    const before = JSON.stringify(source);
    const result = parseMobileSession(source);
    if (!result.ok) throw new Error("expected success");
    expect(JSON.stringify(source)).toBe(before);
    result.session.cueLedger.spoken.push("b");
    expect((source.cueLedger as { spoken: string[] }).spoken).toEqual(["a"]);
  });

  it("keeps what an undoable transit tap restores", () => {
    const previous: Record<string, unknown> = {
      currentLegIndex: 1,
      phase: "riding",
      currentWalkStepIndex: 0,
      stopCursor: 1,
      alongMeters: 0,
      offPlan: true,
      emittedEventIds: ["fp-1:board:1"],
    };
    const source = transitSession();
    const payload = source.payload as { tickState: Record<string, unknown> };
    payload.tickState.lastAction = { type: "alight", legIndex: 1, atMs: NOW, previous };
    const restored = parseMobileSession(JSON.stringify(source));
    if (!restored.ok || restored.session.kind !== "transit")
      throw new Error("expected transit session");
    expect(restored.session.payload.tickState.lastAction?.previous).toEqual(previous);
    delete previous.offPlan;
    delete previous.emittedEventIds;
    expect(parseMobileSession(JSON.stringify(source)).ok).toBe(true);
  });
});

describe("a session stored apart from its start package", () => {
  function split(source: Record<string, unknown>) {
    const complete = parseMobileSession(source);
    if (!complete.ok) throw new Error("expected a valid session");
    const { startPackage, ...payload } = complete.session.payload;
    return { complete: complete.session, startPackage, state: { ...complete.session, payload } };
  }

  it.each([
    ["ground", groundSession()],
    ["transit", transitSession()],
  ])("restores the complete %s session around the same package", (_kind, source) => {
    const { complete, startPackage, state } = split(source);

    const restored = parseMobileSessionState(JSON.stringify(state), startPackage);

    expect(restored).toEqual({ ok: true, session: complete });
    expect(restored.ok && restored.session.payload.startPackage).toBe(startPackage);
  });

  it("checks everything but the package as strictly as a complete session", () => {
    const { startPackage, state } = split(groundSession());
    const code = (value: unknown) => {
      const result = parseMobileSessionState(JSON.stringify(value), startPackage);
      return result.ok ? null : result.code;
    };

    expect(code({ ...state, schemaVersion: 4 })).toBe("unsupported-schema");
    expect(code({ ...state, revision: -1 })).toBe("invalid-session");
    expect(code({ ...state, updatedAtMs: NOW - 1 })).toBe("invalid-session");
    expect(code({ ...state, payload: { ...state.payload, track: [] } })).toBe("invalid-session");
    expect(code({ ...state, payload: { ...state.payload, startPackage } })).toBe("invalid-session");
    expect(parseMobileSessionState("not json", startPackage).ok).toBe(false);
  });

  it("rejects a package of the other kind", () => {
    const { state } = split(groundSession());
    const { startPackage } = split(transitSession());
    expect(parseMobileSessionState(JSON.stringify(state), startPackage).ok).toBe(false);
  });
});

describe("expiry", () => {
  it("expires exactly at expiresAtMs", () => {
    const result = parseMobileSession(groundSession());
    if (!result.ok) throw new Error("expected success");
    const { expiresAtMs } = result.session;
    expect(isMobileSessionExpired(result.session, expiresAtMs - 1)).toBe(false);
    expect(isMobileSessionExpired(result.session, expiresAtMs)).toBe(true);
  });

  it("rejects a lifetime beyond twenty-four hours", () => {
    const tooLong = groundSession({
      expiresAtMs: NOW + 24 * 60 * 60_000 + 1,
    });
    expect(parseMobileSession(tooLong).ok).toBe(false);
  });

  it("rejects an expiry that precedes the start", () => {
    expect(parseMobileSession(groundSession({ expiresAtMs: NOW - 1 })).ok).toBe(false);
  });
});

describe("corrupt and inconsistent records", () => {
  it("reports an unsupported schema version distinctly, so it can be quarantined", () => {
    const result = parseMobileSession(groundSession({ schemaVersion: 2 }));
    expect(result).toEqual({ ok: false, code: "unsupported-schema" });
  });

  it("treats a missing schema version as invalid rather than assuming version 1", () => {
    const { schemaVersion: _dropped, ...rest } = groundSession();
    expect(parseMobileSession(rest)).toEqual({ ok: false, code: "invalid-session" });
  });

  it("rejects updatedAtMs before startedAtMs", () => {
    expect(parseMobileSession(groundSession({ updatedAtMs: NOW - 1 })).ok).toBe(false);
  });

  it("rejects a negative revision", () => {
    expect(parseMobileSession(groundSession({ revision: -1 })).ok).toBe(false);
  });

  it("rejects a payload whose kind disagrees with the session", () => {
    const mismatched = groundSession();
    (mismatched as { kind: string }).kind = "transit";
    expect(parseMobileSession(mismatched).ok).toBe(false);
  });

  it("rejects duplicate cue ids in the ledger", () => {
    const duplicated = groundSession({ cueLedger: { spoken: ["c1", "c1"], events: [] } });
    expect(parseMobileSession(duplicated).ok).toBe(false);
  });

  it("rejects duplicate event ids in the ledger", () => {
    const duplicated = groundSession({ cueLedger: { spoken: [], events: ["e1", "e1"] } });
    expect(parseMobileSession(duplicated).ok).toBe(false);
  });

  it("rejects a refresh token on a ground session", () => {
    const ground = groundSession();
    (ground.payload as Record<string, unknown>).refreshToken = SECRET_TOKEN;
    expect(parseMobileSession(ground).ok).toBe(false);
  });

  it.each(["fixes", "history", "track", "positions", "breadcrumbs"])(
    "rejects the accumulating key %s, which would become a location history",
    (key) => {
      const withHistory = groundSession();
      (withHistory.payload as Record<string, unknown>)[key] = [[8.6, 50.1]];
      expect(parseMobileSession(withHistory).ok).toBe(false);
    },
  );

  it("rejects an out-of-range coordinate in the last accepted fix", () => {
    const bad = groundSession({
      lastAcceptedFix: { coords: [8.6, 91], accuracy: 5, timestampMs: NOW },
    });
    expect(parseMobileSession(bad).ok).toBe(false);
  });

  it.each([null, undefined, 42, "not json", "{}", []])("rejects %p", (value) => {
    expect(parseMobileSession(value).ok).toBe(false);
  });
});

describe("appendToLedger", () => {
  it("adds new ids and ignores repeats", () => {
    expect(appendToLedger(["a"], ["a", "b"])).toEqual(["a", "b"]);
  });

  it("trims the oldest entries beyond the cap", () => {
    const full = Array.from({ length: MOBILE_SESSION_LEDGER_LIMIT }, (_, i) => `c${i}`);
    const next = appendToLedger(full, ["new"]);
    expect(next).toHaveLength(MOBILE_SESSION_LEDGER_LIMIT);
    expect(next.at(-1)).toBe("new");
    expect(next).not.toContain("c0");
  });

  it("does not mutate the source ledger", () => {
    const source = ["a"];
    appendToLedger(source, ["b"]);
    expect(source).toEqual(["a"]);
  });
});

describe("redactSessionForDiagnostics", () => {
  it("returns shape and counts only", () => {
    const result = parseMobileSession(transitSession());
    if (!result.ok) throw new Error("expected success");
    const redacted = redactSessionForDiagnostics(result.session, NOW + 5_000);
    expect(redacted).toEqual({
      kind: "transit",
      status: "active",
      revision: 3,
      ageMs: 5_000,
      connectivity: "offline",
      permissionMode: "background",
      spokenCueCount: 1,
      eventCount: 1,
      hasLastFix: false,
    });
  });

  it("leaks no supplied token, coordinate or fingerprint", () => {
    const source = transitSession({
      lastAcceptedFix: { coords: [8.6, 50.1], accuracy: 5, timestampMs: NOW },
    });
    const result = parseMobileSession(source);
    if (!result.ok) throw new Error("expected success");
    const redacted = redactSessionForDiagnostics(result.session, NOW);
    expect(redacted.hasLastFix).toBe(true);
    const serialized = JSON.stringify(redacted);
    for (const secret of [SECRET_TOKEN, "8.6", "50.1", "fp-1"]) {
      expect(serialized).not.toContain(secret);
    }
  });
});

describe("the terminal acknowledgement", () => {
  it("is the only thing that may outlive a session", async () => {
    const { mobileTerminalAckSchema } = await import("./mobileSession");
    const ack = {
      sessionId: "s-1",
      kind: "transit" as const,
      finalStatus: "arrived" as const,
      finalRevision: 12,
      completedAtMs: NOW,
    };
    expect(mobileTerminalAckSchema.parse(ack)).toEqual(ack);
  });

  it.each(["payload", "lastAcceptedFix", "refreshToken", "route", "stopName", "cueText"])(
    "rejects the location-bearing field %s",
    async (field) => {
      const { mobileTerminalAckSchema } = await import("./mobileSession");
      expect(() =>
        mobileTerminalAckSchema.parse({
          sessionId: "s-1",
          kind: "ground",
          finalStatus: "stopped",
          finalRevision: 1,
          completedAtMs: NOW,
          [field]: "anything",
        }),
      ).toThrow();
    },
  );
});
