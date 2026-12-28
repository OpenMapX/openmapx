import { parseMobileSession, type TransitMobileSession } from "@openmapx/core/navigation";
import {
  type ApiClient,
  ApiClientError,
  ApiRequestAbortedError,
} from "@openmapx/core/navigation/api";
import { describe, expect, it } from "vitest";
import { transitFullSnapshot, transitProgressSnapshot } from "../snapshots/transitSnapshot";
import { nth } from "../testing/nth";
import { FIXTURE_TOKEN, transitSessionFixture } from "../testing/transitFixture";
import { TransitNavigationProcessor } from "./TransitNavigationProcessor";
import { journeysToRefetch, TransitRefreshService } from "./TransitRefreshService";

const NEW_TOKEN = "tok_rotated_replacement";

function session(overrides: Partial<TransitMobileSession> = {}): TransitMobileSession {
  return transitSessionFixture(overrides);
}

interface FakeCall {
  kind: "post" | "get";
  path: string;
  body?: unknown;
  options: { signal?: AbortSignal; timeoutMs?: number };
}

/** A client that records what it was asked and answers with what it is told. */
function fakeClient(handlers: {
  refresh?: () => Promise<unknown>;
  journey?: (path: string) => Promise<unknown>;
}) {
  const calls: FakeCall[] = [];
  const client = {
    post: async (path: string, body: unknown, options: FakeCall["options"]) => {
      calls.push({ kind: "post", path, body, options });
      if (!handlers.refresh) throw new Error("no refresh handler");
      return handlers.refresh();
    },
    get: async (path: string, _query: unknown, options: FakeCall["options"]) => {
      calls.push({ kind: "get", path, options });
      if (!handlers.journey) throw new Error("no journey handler");
      return handlers.journey(path);
    },
  } as unknown as ApiClient;
  return { client, calls };
}

const refreshedItinerary = () => ({
  data: {
    itinerary: {
      refreshToken: NEW_TOKEN,
      legs: [{ mode: "rail", route: { shortName: "S1" }, tripId: "trip-1" }],
    },
  },
});

const service = (client: ApiClient) => new TransitRefreshService({ client });

const request = (overrides: Partial<Parameters<TransitRefreshService["request"]>[0]> = {}) => ({
  requestId: "r1",
  generation: 3,
  session: session(),
  ...overrides,
});

describe("journeysToRefetch", () => {
  it("refetches the ride being taken", () => {
    const riding = session();
    riding.payload.tickState.currentLegIndex = 1;

    expect(journeysToRefetch(riding)).toEqual(["trip-1"]);
  });

  it("skips rides already completed", () => {
    // A stop list nobody will read again is a request spent for nothing.
    const past = session();
    past.payload.tickState.currentLegIndex = 2;

    expect(journeysToRefetch(past)).toEqual([]);
  });

  it("skips walking legs, which have no ride to fetch", () => {
    const walking = session();
    walking.payload.tickState.currentLegIndex = 0;

    expect(journeysToRefetch(walking)).toEqual(["trip-1"]);
  });

  it("returns each trip once", () => {
    const duplicated = session();
    const legs = (duplicated.payload.startPackage.itinerary as { legs: unknown[] }).legs;
    legs.push({ mode: "rail", route: { shortName: "S1" }, tripId: "trip-1" });

    expect(journeysToRefetch(duplicated)).toEqual(["trip-1"]);
  });

  it("asks for no more than the next four rides", () => {
    const long = session();
    const ride = (n: number) => ({ mode: "rail", route: { shortName: "S1" }, tripId: `trip-${n}` });
    long.payload.startPackage.itinerary = { legs: [1, 2, 3, 4, 5, 6].map(ride) };
    long.payload.tickState.currentLegIndex = 1;

    expect(journeysToRefetch(long)).toEqual(["trip-2", "trip-3", "trip-4", "trip-5"]);
  });
});

describe("TransitRefreshService.request", () => {
  it("sends the rotating token and returns the replacement itinerary", async () => {
    const { client, calls } = fakeClient({
      refresh: async () => refreshedItinerary(),
      journey: async () => ({ data: { stops: [{ stopId: "stop-a" }] } }),
    });

    const outcome = await service(client).request(request({ generation: 9, requestId: "r9" }));

    expect(outcome).toMatchObject({
      ok: true,
      generation: 9,
      requestId: "r9",
      itinerary: refreshedItinerary().data.itinerary,
    });
    const refresh = nth(calls, 0);
    expect(refresh.body).toMatchObject({ token: FIXTURE_TOKEN });
    expect(refresh.options.timeoutMs).toBe(15_000);
    // Never abandoned by this side: only the answer carries the rotated token.
    expect(refresh.options.signal).toBeUndefined();
  });

  it("passes on that the server calls its own answer old", async () => {
    const { client } = fakeClient({
      refresh: async () => ({ ...refreshedItinerary(), freshness: { isStale: true } }),
      journey: async () => ({ data: { stops: [] } }),
    });
    expect(await service(client).request(request())).toMatchObject({ ok: true, isStale: true });
  });

  it("retains captures when a hosted journey lookup fails", async () => {
    const { client, calls } = fakeClient({ refresh: async () => refreshedItinerary() });
    const tokenless = session();
    tokenless.payload.refreshToken = null;

    const outcome = await service(client).request(request({ session: tokenless }));

    expect(outcome).toMatchObject({ ok: false, failure: "retryable" });
    expect(calls.map((call) => call.kind)).toEqual(["get"]);
  });

  describe("failure classification", () => {
    it("treats a timeout as ambiguous, because the token may have been spent", async () => {
      const { client } = fakeClient({
        refresh: async () => {
          throw new ApiRequestAbortedError("timeout");
        },
      });

      const outcome = await service(client).request(request());

      // Retrying blindly is a coin flip that silently ends live data when it
      // loses.
      expect(outcome).toMatchObject({ ok: false, failure: "ambiguous" });
    });

    it("treats cancellation after dispatch as ambiguous because the server may have consumed the token", async () => {
      const { client } = fakeClient({
        refresh: async () => {
          throw new ApiRequestAbortedError("aborted");
        },
      });

      const outcome = await service(client).request(request());

      expect(outcome).toMatchObject({ ok: false, failure: "ambiguous" });
    });

    it("treats an answer with no replacement token as a rejection", async () => {
      const { client } = fakeClient({ refresh: async () => ({ data: {} }) });

      expect(await service(client).request(request())).toMatchObject({
        ok: false,
        failure: "rejected",
      });
    });

    it("treats an unexplained error as ambiguous", async () => {
      const { client } = fakeClient({
        refresh: async () => {
          throw new Error(`socket hang up for token ${FIXTURE_TOKEN}`);
        },
      });

      const outcome = await service(client).request(request());
      expect(outcome).toMatchObject({ ok: false, failure: "ambiguous" });
      expect(JSON.stringify(outcome)).not.toContain(FIXTURE_TOKEN);
    });
  });

  describe("ridden stop lists", () => {
    it("keeps the rotating token when a journey fetch fails", async () => {
      // The itinerary call already spent the token; failing here would throw
      // away its replacement for a stale stop list we already have.
      const { client } = fakeClient({
        refresh: async () => refreshedItinerary(),
        journey: async () => {
          throw new Error("journey unavailable");
        },
      });

      const outcome = await service(client).request(request());

      expect(outcome.ok).toBe(true);
      expect(outcome.ok && outcome.journeys["trip-1"]).toBeUndefined();
    });
  });
});

it.each([400, 409, 503])(
  "classifies HTTP %s without discarding a retryable handle",
  async (status) => {
    const { client } = fakeClient({
      refresh: async () => {
        throw new ApiClientError(status, null, null);
      },
    });
    expect(await service(client).request(request())).toMatchObject({
      ok: false,
      failure: status === 503 ? "retryable" : "rejected",
    });
  },
);
it("does not apply a fallback replan returned by the server", async () => {
  const { client } = fakeClient({
    refresh: async () => ({ data: { ...refreshedItinerary().data, fallbackOccurred: true } }),
  });
  expect(await service(client).request(request())).toMatchObject({
    ok: false,
    failure: "rejected",
  });
});

it("refreshes hosted journey captures without an itinerary token or a second owner", async () => {
  const hosted = session();
  hosted.payload.refreshToken = null;
  const { client, calls } = fakeClient({
    journey: async () => ({
      data: {
        stops: [
          {
            stopId: "stop-a",
            departurePlatform: { code: "3", kind: "correction", sourceId: "siri" },
          },
        ],
      },
    }),
  });
  const outcome = await service(client).request(request({ session: hosted }));
  expect(calls.some((call) => call.kind === "post")).toBe(false);
  expect(outcome).toMatchObject({
    ok: true,
    journeys: { "trip-1": [{ departurePlatform: { code: "3" } }] },
  });
});

describe("a refused mobile protocol", () => {
  const refused = () => new ApiClientError(426, { code: "MOBILE_PROTOCOL_UNSUPPORTED" }, null);

  it("is reported as an update the rider must install", async () => {
    const { client } = fakeClient({
      refresh: async () => {
        throw refused();
      },
      journey: async () => ({ data: { stops: [] } }),
    });
    expect(await service(client).request(request())).toMatchObject({
      ok: false,
      failure: "update-required",
    });
  });

  it("does not cost the replacement for a token that was spent beside it", async () => {
    const { client } = fakeClient({
      refresh: async () => refreshedItinerary(),
      journey: async () => {
        throw refused();
      },
    });
    expect(await service(client).request(request())).toMatchObject({ ok: true, journeys: {} });
  });

  it("is reported from capture polling, too, not read as a missing journey", async () => {
    const hosted = session();
    hosted.payload.refreshToken = null;
    const { client } = fakeClient({
      journey: async () => {
        throw refused();
      },
    });
    expect(await service(client).request(request({ session: hosted }))).toMatchObject({
      ok: false,
      failure: "update-required",
    });
  });
});

describe("refreshing two rides", () => {
  const now = 1_700_000_110_000;
  const processor = new TransitNavigationProcessor();
  const poll = { requestId: "r1", generation: 1 };

  function twoRides() {
    const current = session();
    const { startPackage, tickState } = current.payload;
    const legs = startPackage.itinerary.legs as Record<string, unknown>[];
    delete startPackage.itinerary.refreshToken;
    legs.push({ ...nth(legs, 1), tripId: "trip-2" });
    const first = nth(startPackage.captures, 0);
    nth(first.stops, -1).expectedArrival = "2026-08-09T08:42:00Z";
    startPackage.captures.push({ ...structuredClone(first), legIndex: 3, tripId: "trip-2" });
    Object.assign(tickState, { phase: "riding", currentLegIndex: 1 });
    current.payload.refreshToken = null;
    current.payload.refresh = { ...poll, status: "in-flight", attempts: 0 };
    return current;
  }

  function apply(
    current: TransitMobileSession,
    outcome: Awaited<ReturnType<TransitRefreshService["request"]>>,
  ) {
    const mutation = processor.applyRefresh(current, outcome, now);
    const saved = parseMobileSession(JSON.stringify(mutation?.session));
    if (!saved.ok || saved.session.kind !== "transit") throw Error("not saved");
    return saved.session;
  }

  it.each(["failed", "empty", "wrong stops", "wrong trip", "stale", "partial"])(
    "keeps the first ride's last times and warning when its response is %s",
    async (problem) => {
      const current = twoRides();
      const { captures } = current.payload.startPackage;
      const stops = structuredClone(nth(captures, 0).stops);
      nth(stops, -1).expectedArrival = "2026-08-09T08:45:00Z";
      const { client } = fakeClient({
        journey: async (path) => {
          if (path.endsWith("trip-2")) return { data: { stops } };
          if (problem === "failed") throw Error("unavailable");
          if (problem === "empty") return { data: { stops: [] } };
          if (problem === "wrong trip") return { data: { id: "another-trip", stops } };
          if (problem === "wrong stops") return { data: { stops: stops.slice(1) } };
          return {
            data: { stops },
            freshness: { isStale: problem === "stale", isPartial: problem === "partial" },
          };
        },
      });
      const outcome = await service(client).request({ ...poll, session: current });
      const next = apply(current, outcome);
      expect(transitFullSnapshot(next).liveStatus.refresh).toBe("stale");
      expect(
        next.payload.startPackage.captures.map((c) => c.stops.at(-1)?.expectedArrival),
      ).toEqual(["2026-08-09T08:42:00Z", "2026-08-09T08:45:00Z"]);
      // Both a transfer and undo can change which ride matters between polls.
      next.payload.tickState.currentLegIndex = 2;
      expect(transitProgressSnapshot(next).liveStatus.refresh).toBe("ready");
      next.payload.tickState.currentLegIndex = 1;
      expect(transitProgressSnapshot(next).liveStatus.refresh).toBe("stale");
    },
  );

  it("uses the ride at display time, even if it changed while the requests were out", async () => {
    const current = twoRides();
    const { stops } = nth(current.payload.startPackage.captures, 0);
    const { client } = fakeClient({
      journey: async (path) => ({ data: { stops: path.endsWith("trip-1") ? stops : [] } }),
    });
    const outcome = await service(client).request({ ...poll, session: current });
    current.payload.tickState.currentLegIndex = 3;
    const next = apply(current, outcome);
    expect(transitFullSnapshot(next).liveStatus.refresh).toBe("stale");
    next.payload.tickState.currentLegIndex = 1;
    expect(transitProgressSnapshot(next).liveStatus.refresh).toBe("ready");
  });

  it("keeps a partial itinerary's replacement token without calling its times live", async () => {
    const current = session();
    current.payload.refresh = { ...poll, status: "in-flight", attempts: 0 };
    const { client } = fakeClient({
      refresh: async () => ({
        data: { itinerary: { ...current.payload.startPackage.itinerary, refreshToken: NEW_TOKEN } },
        freshness: { isPartial: true },
      }),
    });
    const next = apply(current, await service(client).request({ ...poll, session: current }));
    expect(next.payload.refreshToken).toBe(NEW_TOKEN);
    expect(transitFullSnapshot(next).liveStatus.refresh).toBe("stale");
  });

  it("refreshes the matching ride's crowding and exact credit without another request", async () => {
    const current = twoRides();
    const { stops } = nth(current.payload.startPackage.captures, 0);
    const contributors = [{ sourceId: "load", name: "Passenger count" }];
    const { client, calls } = fakeClient({
      journey: async (path) => ({
        data: {
          id: path.endsWith("trip-1") ? "trip-1" : "another-trip",
          stops,
          occupancy: "medium",
          contributors: [{ sourceId: "plan", name: "Planner" }],
          fieldContributors: { occupancy: contributors },
        },
        freshness: {
          isStale: false,
          hasRealtimeData: true,
          fetchedAt: new Date(now).toISOString(),
          dataAsOf: new Date(now - 15_000).toISOString(),
        },
      }),
    });
    const next = apply(current, await service(client).request({ ...poll, session: current }));
    expect(calls.map((c) => c.kind)).toEqual(["get", "get"]);
    const captures = transitFullSnapshot(next).captures;
    expect(captures.map((c) => c.occupancy)).toEqual([
      { level: "medium", observedAtMs: now - 15_000, contributors },
      undefined,
    ]);
    const lacking = fakeClient({ journey: async () => ({ data: { stops } }) });
    next.payload.refresh = { ...poll, status: "in-flight", attempts: 0 };
    const again = apply(next, await service(lacking.client).request({ ...poll, session: next }));
    expect(nth(again.payload.startPackage.captures, 0).occupancy).toBeUndefined();
  });
});
