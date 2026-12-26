import { type MobileNavigationSession, routeFingerprint } from "@openmapx/core/navigation";
import { describe, expect, it, vi } from "vitest";
import { createRemoteWork, type RemoteWorkDeps } from "./createRemoteWork";
import type { ReferenceOutcome } from "./ground/GroundReferenceService";
import type { RerouteOutcome } from "./ground/GroundRerouteService";
import { groundSessionFixture } from "./testing/groundFixture";
import { transitSessionFixture } from "./testing/transitFixture";

const NOW = 1_700_000_100_000;

/** Remote work whose requests are never answered, except where a test says how. */
function remoteWork(deps: Partial<RemoteWorkDeps>) {
  const unasked = () => ({ request: vi.fn(), abortAll: vi.fn() });
  return createRemoteWork({
    repository: { loadActive: async () => null },
    reroute: unasked(),
    applyReroute: vi.fn(),
    references: unasked(),
    applyReferences: vi.fn(),
    hazards: unasked(),
    applyHazards: vi.fn(),
    routeCheck: unasked(),
    applyRouteCheck: vi.fn(),
    visible: () => true,
    plansRoutes: () => true,
    transitRefresh: { request: vi.fn() },
    applyTransitRefresh: vi.fn(),
    now: () => NOW,
    diagnostics: { record: vi.fn() },
    ...deps,
  });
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
        return {
          ok: true,
          requestId: request.requestId,
          sessionId: request.session.sessionId,
          baseRevision: request.session.revision,
          route: {},
        };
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
  const answered = (requestId: string): ReferenceOutcome => ({
    ok: true,
    requestId,
    sessionId: "session-1",
    countries: { startIndex: 0, byPoint: [] },
    signalsAlong: [],
    signalSpans: [{ from: 0, to: 1_000 }],
  });
  const failed = (code: "network" | "aborted") => (requestId: string) => ({
    ok: false as const,
    requestId,
    sessionId: "session-1",
    code,
  });

  function referenceHarness(
    session: MobileNavigationSession | null,
    answer: (requestId: string) => ReferenceOutcome = answered,
  ) {
    const request = vi.fn(async ({ requestId }: { requestId: string }) => answer(requestId));
    const apply = vi.fn(async () => undefined);
    const work = remoteWork({
      repository: { loadActive: async () => session },
      references: { request, abortAll: vi.fn() },
      applyReferences: apply,
    });
    return { work, request, apply };
  }

  it("asks for the references of the route the session still follows", async () => {
    const session = activeGround(undefined);
    if (session.kind !== "ground") throw new Error("not ground");
    const fingerprint = routeFingerprint(session.payload.startPackage.route.geometry);
    const { work, request, apply } = referenceHarness(session);

    await work.port.references(fingerprint);
    await work.idle();

    expect(request).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it("does not ask for a route the session no longer follows", async () => {
    const { work, request } = referenceHarness(activeGround(undefined));

    await work.port.references("another-route");
    await work.idle();

    expect(request).not.toHaveBeenCalled();
  });

  it("does not start over while the same route is being answered", async () => {
    const session = activeGround(undefined);
    if (session.kind !== "ground") throw new Error("not ground");
    const fingerprint = routeFingerprint(session.payload.startPackage.route.geometry);
    const { work, request } = referenceHarness(session);

    await Promise.all([work.port.references(fingerprint), work.port.references(fingerprint)]);
    await work.idle();
    expect(request).toHaveBeenCalledTimes(1);

    await work.port.references(fingerprint);
    await work.idle();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["failed", failed("network"), 2],
    ["was given up", failed("aborted"), 1],
  ] as const)(
    "asks once more when the connection came back before the request %s",
    async (_, answer, requests) => {
      const session = activeGround(undefined);
      if (session.kind !== "ground") throw new Error("not ground");
      const fingerprint = routeFingerprint(session.payload.startPackage.route.geometry);
      const { work, request } = referenceHarness(session, answer);

      await Promise.all([work.port.references(fingerprint), work.port.references(fingerprint)]);
      await work.idle();

      expect(request).toHaveBeenCalledTimes(requests);
    },
  );
});
