import { describe, expect, it } from "vitest";
import {
  isCurrentGeneration,
  onRefreshFailed,
  onRefreshRequested,
  onRefreshSucceeded,
  REFRESH_INTERVAL_MS,
  REQUEST_TIMEOUT_MS,
  RETRY_DELAYS_MS,
  type RefreshRuntime,
  shouldRefresh,
  shownRefreshStatus,
} from "./refreshState";

const NOW = 1_700_000_100_000;
const READY: RefreshRuntime = { status: "ready", generation: 1, attempts: 0 };

function context(overrides: Partial<Parameters<typeof shouldRefresh>[0]> = {}) {
  return {
    runtime: READY,
    hasToken: true,
    connectivity: "online" as const,
    status: "active" as const,
    nowMs: NOW,
    ...overrides,
  };
}

describe("shouldRefresh", () => {
  it("refreshes a ready, online, active session", () => {
    expect(shouldRefresh(context())).toEqual({ refresh: true });
  });

  it("sends only one request at a time", () => {
    // Two concurrent calls would spend the same rotating token twice.
    expect(
      shouldRefresh(context({ runtime: { ...READY, status: "in-flight", requestId: "r1" } })),
    ).toEqual({ refresh: false, reason: "in-flight" });
  });

  it("never refreshes a broken chain", () => {
    // Once the token may have been consumed, waiting does not make it valid.
    expect(shouldRefresh(context({ runtime: { ...READY, status: "broken" } }))).toEqual({
      refresh: false,
      reason: "broken",
    });
  });

  it("does not refresh while offline", () => {
    expect(shouldRefresh(context({ connectivity: "offline" }))).toEqual({
      refresh: false,
      reason: "offline",
    });
  });

  it("refreshes when connectivity is merely unknown", () => {
    expect(shouldRefresh(context({ connectivity: "unknown" }))).toEqual({ refresh: true });
  });

  it("does not refresh without a token", () => {
    expect(shouldRefresh(context({ hasToken: false }))).toEqual({
      refresh: false,
      reason: "no-token",
    });
  });

  it.each(["arrived", "stopped", "expired", "error"] as const)(
    "does not refresh a %s session",
    (status) => {
      expect(shouldRefresh(context({ status }))).toEqual({ refresh: false, reason: "terminal" });
    },
  );

  it("waits out the interval between refreshes", () => {
    const waiting = { ...READY, nextAttemptAtMs: NOW + 10_000 };

    expect(shouldRefresh(context({ runtime: waiting }))).toEqual({
      refresh: false,
      reason: "too-soon",
    });
    expect(shouldRefresh(context({ runtime: waiting, nowMs: NOW + 10_000 }))).toEqual({
      refresh: true,
    });
  });

  it("does not refresh more often than the interval, however many callbacks arrive", () => {
    const runtime = onRefreshSucceeded(READY, NOW);

    for (let tick = 0; tick < 20; tick += 1) {
      const decision = shouldRefresh(context({ runtime, nowMs: NOW + tick * 1_000 }));
      expect(decision).toEqual({ refresh: false, reason: "too-soon" });
    }
    expect(shouldRefresh(context({ runtime, nowMs: NOW + REFRESH_INTERVAL_MS }))).toEqual({
      refresh: true,
    });
    expect(runtime.status).toBe("ready");
  });
});

describe("refresh transitions", () => {
  it("bumps the generation when a request goes out", () => {
    const inFlight = onRefreshRequested(READY, "r1", NOW);

    expect(inFlight.status).toBe("in-flight");
    expect(inFlight.generation).toBe(2);
    expect(inFlight.requestId).toBe("r1");
    expect(inFlight.nextAttemptAtMs).toBe(NOW + REQUEST_TIMEOUT_MS + 5_000);
  });

  it("schedules the next refresh on success and clears the failure count", () => {
    const done = onRefreshSucceeded({ ...READY, attempts: 3 }, NOW);

    expect(done.status).toBe("ready");
    expect(done.attempts).toBe(0);
    expect(done.nextAttemptAtMs).toBe(NOW + REFRESH_INTERVAL_MS);
  });

  describe("failure", () => {
    const inFlight: RefreshRuntime = {
      status: "in-flight",
      generation: 2,
      requestId: "r1",
      attempts: 0,
    };

    it.each(["rejected", "ambiguous", "retryable", "update-required"] as const)(
      "stops calling the times live after a %s one, until the next answer",
      (failure) => {
        const failed = onRefreshFailed(inFlight, failure, NOW);
        const shown = shownRefreshStatus(failed);
        expect(shown).toBe(failed.status === "broken" ? "broken" : "stale");
        const retried = onRefreshRequested(failed, "r2", NOW + 30_000);
        expect(shownRefreshStatus(retried)).toBe("stale");
        expect(shownRefreshStatus(onRefreshSucceeded(retried, NOW + 31_000))).toBe("ready");
      },
    );

    it("breaks the chain when the server rejected the token", () => {
      expect(onRefreshFailed(inFlight, "rejected", NOW).status).toBe("broken");
    });

    it("stops refreshing and records the update when the server refused the protocol", () => {
      for (const hasToken of [true, false]) {
        const refused = onRefreshFailed(inFlight, "update-required", NOW, hasToken);
        expect(refused).toMatchObject({ status: "broken", updateRequired: true });
        expect(shouldRefresh(context({ runtime: refused, hasToken })).refresh).toBe(false);
      }
    });

    it("retries a lost reply within the bounded replay window, then stops", () => {
      const first = onRefreshFailed(inFlight, "ambiguous", NOW);
      expect(first.status).toBe("ready");
      const second = onRefreshFailed(
        onRefreshRequested(first, "r2", NOW + 30_000),
        "ambiguous",
        NOW + 45_000,
      );
      expect(second.status).toBe("ready");
      expect(
        onRefreshFailed(onRefreshRequested(second, "r3", NOW + 75_000), "ambiguous", NOW + 90_000)
          .status,
      ).toBe("broken");
      expect(shouldRefresh(context({ runtime: first, nowMs: NOW + 120_000 }))).toEqual({
        refresh: false,
        reason: "broken",
      });
    });

    it("backs off further with each request that was not carried out, but never gives up", () => {
      let runtime = inFlight;
      const delays: number[] = [];
      for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
        runtime = onRefreshFailed(runtime, "retryable", NOW);
        expect(runtime).toMatchObject({ status: "ready", attempts: attempt + 1 });
        delays.push((runtime.nextAttemptAtMs ?? 0) - NOW);
      }

      expect(delays).toEqual([...RETRY_DELAYS_MS, RETRY_DELAYS_MS.at(-1)]);
    });
  });
});

describe("isCurrentGeneration", () => {
  const inFlight: RefreshRuntime = {
    status: "in-flight",
    generation: 4,
    requestId: "r4",
    attempts: 0,
  };

  it("accepts the reply the session is waiting for", () => {
    expect(isCurrentGeneration(inFlight, { generation: 4, requestId: "r4" })).toBe(true);
  });

  it("rejects a reply from a generation a replan superseded", () => {
    expect(isCurrentGeneration(inFlight, { generation: 3, requestId: "r4" })).toBe(false);
  });

  it("rejects a reply whose request the session never made", () => {
    expect(isCurrentGeneration(inFlight, { generation: 4, requestId: "somewhere-else" })).toBe(
      false,
    );
  });

  it("rejects every reply once the session moved on", () => {
    const moved = onRefreshSucceeded(inFlight, NOW);

    expect(isCurrentGeneration(moved, { generation: 4, requestId: "r4" })).toBe(false);
  });
});

it("does not extend the replay window when a retry receives 503", () => {
  const ambiguous = onRefreshFailed(
    onRefreshRequested(READY, "r1", NOW),
    "ambiguous",
    NOW + 15_000,
  );
  const unavailable = onRefreshFailed(
    onRefreshRequested(ambiguous, "r2", NOW + 45_000),
    "retryable",
    NOW + 60_000,
  );
  expect(unavailable.firstAttemptAtMs).toBe(NOW);
  expect(shouldRefresh(context({ runtime: unavailable, nowMs: NOW + 120_000 }))).toEqual({
    refresh: false,
    reason: "broken",
  });
});

it("bounds failure counters within the persisted-session schema", () => {
  const runtime: RefreshRuntime = {
    status: "ready",
    generation: 1,
    attempts: 64,
    ambiguousAttempts: 3,
  };
  expect(onRefreshFailed(runtime, "ambiguous", NOW).ambiguousAttempts).toBe(3);
  expect(onRefreshFailed(runtime, "retryable", NOW).attempts).toBe(64);
});
