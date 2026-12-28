import type { MobileNavigationSession } from "@openmapx/core/navigation";
import { describe, expect, it, vi } from "vitest";
import { createRemoteWork, type RemoteWorkDeps } from "./createRemoteWork";
import type { ReferenceOutcome } from "./ground/GroundReferenceService";
import type { RerouteOutcome } from "./ground/GroundRerouteService";
import { groundSessionFixture } from "./testing/groundFixture";
import { transitSessionFixture } from "./testing/transitFixture";

const NOW = 1_700_000_100_000;

/** Remote work whose requests are never answered, except where a test says how. */
function remoteWork(deps: Partial<RemoteWorkDeps>) {
  const unasked = () => ({ request: vi.fn(async () => null), abortAll: vi.fn() });
  const started: Promise<void>[] = [];
  const work = createRemoteWork({
    repository: { loadActive: async () => null },
    reroute: unasked(),
    applyReroute: vi.fn(),
    references: unasked(),
    applyReferences: vi.fn(),
    hazards: unasked(),
    applyHazards: vi.fn(),
    routeCheck: unasked(),
    applyRouteCheck: vi.fn(),
    share: { ...unasked(), end: vi.fn(async () => null) },
    applyShareRefusal: vi.fn(),
    offline: () => false,
    visible: () => true,
    plansRoutes: () => true,
    transitRefresh: { request: vi.fn(async () => null as never) },
    applyTransitRefresh: vi.fn(),
    now: () => NOW,
    diagnostics: { record: vi.fn() },
    track: (task) => started.push(task),
    ...deps,
  });
  return {
    ...work,
    /** Everything started so far, and what that started in turn. */
    async idle() {
      for (let done = -1; done < started.length; ) {
        done = started.length;
        await Promise.all(started);
        await new Promise((resolve) => setTimeout(resolve));
      }
    },
  };
}

function activeGround(requestId: string | undefined, withFix = true): MobileNavigationSession {
  const base = groundSessionFixture({ status: "active" });
  return {
    ...base,
    ...(withFix
      ? { lastAcceptedFix: { coords: [8.685, 50.115], accuracy: 5, timestampMs: NOW } }
      : {}),
    payload: {
      ...base.payload,
      reroute: { status: "pending", attempts: 0, ...(requestId ? { requestId } : {}) },
    },
  } as MobileNavigationSession;
}

function harness(session: MobileNavigationSession | null, plansRoutes = true) {
  const requests: Array<{ requestId: string; origin: [number, number] }> = [];
  const applied: RerouteOutcome[] = [];
  let aborts = 0;
  const work = remoteWork({
    repository: { loadActive: async () => session },
    plansRoutes: () => plansRoutes,
    reroute: {
      request: async (request) => {
        requests.push({ requestId: request.requestId, origin: request.origin });
        return { requestId: request.requestId, code: "no-route" };
      },
      abortAll: () => {
        aborts += 1;
      },
    },
    applyReroute: async (outcome) => {
      applied.push(outcome);
    },
  });
  return { work, requests, applied, aborts: () => aborts };
}

describe("createRemoteWork reroute", () => {
  it("requests from the raw last fix and hands the answer back", async () => {
    const { work, requests, applied, aborts } = harness(activeGround("r1"));

    await work.port.reroute("r1");
    await work.idle();

    expect(requests).toEqual([{ requestId: "r1", origin: [8.685, 50.115] }]);
    expect(applied.map((outcome) => outcome.requestId)).toEqual(["r1"]);
    // A newer request always supersedes whatever was still in flight.
    expect(aborts()).toBe(1);
  });

  it("asks for no route while a recorded trip is replayed", async () => {
    const { work, requests } = harness(activeGround("req-1"), false);
    await work.port.reroute("req-1");
    expect(requests).toEqual([]);
  });

  it("does not start a request the session no longer wants", async () => {
    const { work, requests } = harness(activeGround("r2"));

    await work.port.reroute("r1");
    await work.idle();

    expect(requests).toEqual([]);
  });

  it("cannot reroute without a position to route from", async () => {
    const { work, requests } = harness(activeGround("r1", false));

    await work.port.reroute("r1");

    expect(requests).toEqual([]);
  });

  it("does nothing without an active session", async () => {
    const { work, requests } = harness(null);

    await work.port.reroute("r1");

    expect(requests).toEqual([]);
  });
});
it("runs native transit refresh through the remote-work production port", async () => {
  const session = transitSessionFixture();
  session.payload.refresh = { status: "in-flight", generation: 2, requestId: "r1", attempts: 0 };
  const request = vi.fn(async () => ({
    ok: false as const,
    sessionId: session.sessionId,
    requestId: "r1",
    generation: 2,
    failure: "ambiguous" as const,
  }));
  const apply = vi.fn();
  const work = remoteWork({
    repository: { loadActive: async () => session },
    transitRefresh: { request },
    applyTransitRefresh: apply,
  });
  await work.port.transitRefresh("r1");
  await work.idle();
  expect(request).toHaveBeenCalledTimes(1);
  expect(apply).toHaveBeenCalledTimes(1);
});

describe("createRemoteWork references", () => {
  const ROUTE = "session-1:route:1";
  const answered: ReferenceOutcome = {
    routeId: ROUTE,
    signalsAlong: [],
    signalSpans: [{ from: 0, to: 1_000 }],
  };

  function referenceHarness(answer: ReferenceOutcome | null = answered, offline = () => false) {
    const request = vi.fn(async () => answer);
    const apply = vi.fn(async () => undefined);
    const work = remoteWork({
      repository: { loadActive: async () => activeGround(undefined) },
      references: { request, abortAll: vi.fn() },
      applyReferences: apply,
      offline,
    });
    return { work, request, apply };
  }

  it("asks for the references of the route the session still follows", async () => {
    const { work, request, apply } = referenceHarness();

    await work.port.references(ROUTE);
    await work.idle();
    expect(request).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledTimes(1);

    await work.port.references("another-route");
    await work.idle();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("does not start over while the same route is being answered", async () => {
    const { work, request } = referenceHarness();

    await Promise.all([work.port.references(ROUTE), work.port.references(ROUTE)]);
    await work.idle();
    expect(request).toHaveBeenCalledTimes(1);

    await work.port.references(ROUTE);
    await work.idle();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["failed", { routeId: ROUTE }, 2],
    ["was given up", null, 1],
  ] as const)(
    "asks once more when the connection came back before the request %s",
    async (_, answer, requests) => {
      const { work, request } = referenceHarness(answer);

      await Promise.all([work.port.references(ROUTE), work.port.references(ROUTE)]);
      await work.idle();

      expect(request).toHaveBeenCalledTimes(requests);
    },
  );

  it("asks nothing while offline, nor again when the connection went away meanwhile", async () => {
    let offline = true;
    const { work, request } = referenceHarness({ routeId: ROUTE }, () => offline);
    await work.port.references(ROUTE);
    expect(request).not.toHaveBeenCalled();

    offline = false;
    await Promise.all([work.port.references(ROUTE), work.port.references(ROUTE)]);
    offline = true;
    await work.idle();
    expect(request).toHaveBeenCalledTimes(1);
  });
});

it("gives up what was asked about a route, but never a refresh whose token may be spent", () => {
  const clients = {
    reroute: { request: vi.fn(), abortAll: vi.fn() },
    references: { request: vi.fn(), abortAll: vi.fn() },
    hazards: { request: vi.fn(), abortAll: vi.fn() },
    routeCheck: { request: vi.fn(), abortAll: vi.fn() },
  };
  remoteWork(clients).abortRouteWork();
  for (const { abortAll } of Object.values(clients)) expect(abortAll).toHaveBeenCalledTimes(1);
});
