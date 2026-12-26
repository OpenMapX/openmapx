import type { ApiClient } from "@openmapx/core/navigation/api";
import { describe, expect, it } from "vitest";
import { GroundRouteCheckService } from "./GroundRouteCheckService";
import {
  type DriveOptions,
  drivingAt,
  pointAt,
  roadGeometry,
  routeAlong,
  routeIdOf,
} from "./testing/straightRoad";

/** The road ahead from 20 km on, as the router times it now. */
const AHEAD = (seconds: number, baselineDuration?: number) => ({
  ...routeAlong(roadGeometry(20_000, 100_000), 80_000, seconds),
  ...(baselineDuration !== undefined && { baselineDuration }),
});
const BYPASS = {
  ...routeAlong(
    [...roadGeometry(20_000, 30_000), pointAt(40_000, 5_000), pointAt(100_000)],
    78_000,
    3_000,
  ),
  baselineDuration: 2_900,
};

async function check(
  answers: unknown[],
  {
    offers = true,
    along = 20_000,
    ...options
  }: DriveOptions & { offers?: boolean; along?: number },
) {
  const calls: Record<string, string>[] = [];
  const client = {
    get: async (_path: string, params: Record<string, string>) => {
      calls.push(params);
      const answer = answers[calls.length - 1];
      if (answer instanceof Error) throw answer;
      return answer;
    },
  } as unknown as ApiClient;
  const session = drivingAt(along, options);
  const outcome = await new GroundRouteCheckService({ client }).request({
    requestId: routeIdOf(session),
    session,
    offers,
  });
  return { outcome, calls };
}

describe("GroundRouteCheckService", () => {
  it("times the road ahead by the router's answer for it", async () => {
    const { outcome, calls } = await check([{ routes: [AHEAD(6_000, 4_000)] }], {
      guided: { routeProvider: "traffic-router" },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ mode: "driving", provider: "traffic-router", heading: "90" });
    expect(outcome).toMatchObject({
      ok: true,
      fromMeters: 20_000,
      remainingSeconds: 6_000,
      trafficKnown: true,
      timing: { fromMeters: 20_000 },
      divergent: [],
    });
  });

  it("asks a router that prefers other roads for the ones ahead too", async () => {
    const { outcome, calls } = await check(
      [{ routes: [BYPASS] }, { routes: [AHEAD(5_500, 4_000)] }],
      {},
    );
    expect(calls).toHaveLength(2);
    expect(calls[1]?.waypoints?.split(";")).toHaveLength(3);
    expect(outcome).toMatchObject({ remainingSeconds: 5_500, trafficKnown: true });
    expect(outcome.ok && outcome.divergent).toHaveLength(1);
  });

  it("compares by the plan's own time when the router knows no traffic", async () => {
    const { baselineDuration: _none, ...bypass } = BYPASS;
    const { outcome, calls } = await check([{ routes: [bypass, AHEAD(1)] }], {});
    expect(calls).toHaveLength(1);
    expect(outcome).toMatchObject({ remainingSeconds: 4_000, trafficKnown: false });
    expect(outcome).not.toHaveProperty("timing");
  });

  it("asks nothing when there is neither traffic to learn nor time to save", async () => {
    const short = { along: 99_000 };
    const known = { payload: { trafficKnown: true } };
    expect((await check([], short)).calls).toHaveLength(0);
    expect((await check([], { offers: false })).calls).toHaveLength(0);
    expect((await check([{ routes: [] }], { ...short, ...known })).calls).toHaveLength(1);
  });

  it("reports a failure without its message", async () => {
    const { outcome } = await check([new Error("https://example.org/?waypoints=8,50")], {});
    expect(outcome).toEqual({
      ok: false,
      requestId: expect.any(String),
      sessionId: "session-1",
      code: "network",
    });
  });
});
