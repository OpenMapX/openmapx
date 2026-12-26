import type { GroundMobileSession } from "@openmapx/core/navigation";
import { type ApiClient, ApiClientError } from "@openmapx/core/navigation/api";
import { describe, expect, it } from "vitest";
import { groundSessionFixture } from "../testing/groundFixture";
import { nth } from "../testing/nth";
import { GroundRerouteService, rerouteWaypoints } from "./GroundRerouteService";
import { applyGroundReplacement } from "./groundReplacement";

const NOW = 1_700_000_100_000;
const ORIGIN: [number, number] = [8.7, 50.15];

const GEOMETRY: Array<[number, number]> = Array.from({ length: 50 }, (_, index) => [
  8.68 + index * 0.001,
  50.11,
]);

function session(overrides: Partial<GroundMobileSession> = {}): GroundMobileSession {
  const base = groundSessionFixture({ status: "active", revision: 7, ...overrides });
  return {
    ...base,
    payload: {
      ...base.payload,
      startPackage: {
        ...base.payload.startPackage,
        route: { ...base.payload.startPackage.route, geometry: GEOMETRY } as never,
        destinationWaypoints: [
          [8.68, 50.11],
          [8.71, 50.11],
          [8.727, 50.11],
        ],
        routeOptions: { avoidTolls: true, avoidFerries: true },
      },
      progress: { alongMeters: 2_500 } as never,
    },
  };
}

/** A client that records what it was asked and answers with what it is told. */
function fakeClient(answer: unknown | (() => Promise<unknown>)) {
  const calls: Array<{ path: string; params: Record<string, string>; options: unknown }> = [];
  const client = {
    get: async (path: string, params: Record<string, string>, options: unknown) => {
      calls.push({ path, params, options });
      return typeof answer === "function" ? await (answer as () => Promise<unknown>)() : answer;
    },
  } as unknown as ApiClient;
  return { client, calls };
}

function routeAnswer() {
  return {
    routes: [
      {
        distance: 3_000,
        duration: 400,
        geometry: GEOMETRY,
        mode: "driving",
        steps: [{ instruction: "Continue", distance: 3_000, duration: 400 }],
      },
    ],
  };
}

describe("rerouteWaypoints", () => {
  it("keeps an origin-to-destination pair intact", () => {
    const simple = session();
    simple.payload.startPackage.destinationWaypoints = [
      [8.68, 50.11],
      [8.727, 50.11],
    ];

    const waypoints = rerouteWaypoints({ session: simple, origin: ORIGIN });

    expect(waypoints).toEqual([ORIGIN, [8.727, 50.11]]);
  });
});

describe("GroundRerouteService", () => {
  it("preserves cycling preferences in background reroute requests", async () => {
    const current = session();
    current.payload.startPackage.mode = "cycling";
    current.payload.startPackage.routeOptions = {
      bikeProfile: "gravel",
      bikeHillPreference: "strongly-avoid",
      bikePreferQuietRoads: true,
      bikePreferSmoothSurfaces: true,
      bikeSpeedKmh: 19.5,
    };
    const { client, calls } = fakeClient(routeAnswer());
    await service(client).request({ requestId: "bike", session: current, origin: ORIGIN });
    expect(calls[0]?.params).toMatchObject({
      mode: "cycling",
      bikeProfile: "gravel",
      bikeHillPreference: "strongly-avoid",
      bikePreferQuietRoads: "true",
      bikePreferSmoothSurfaces: "true",
      bikeSpeedKmh: "19.5",
    });
  });

  it("asks for the new route in the language and units the session uses now", async () => {
    const { client, calls } = fakeClient(routeAnswer());

    const outcome = await service(client).request({
      requestId: "r1",
      session: session({ locale: "de", units: "imperial" }),
      origin: ORIGIN,
    });

    expect(calls[0]?.params).toMatchObject({ lang: "de", units: "imperial" });
    expect(outcome).toMatchObject({ route: { locale: "de", units: "imperial" } });
  });

  const service = (client: ApiClient, inPage = false) =>
    new GroundRerouteService({ client, inPage });

  it("returns the replacement for the request, by the preferences of the trip", async () => {
    const { client, calls } = fakeClient(routeAnswer());

    const outcome = await service(client).request({
      requestId: "r1",
      session: session(),
      origin: ORIGIN,
    });

    expect(outcome).toMatchObject({ requestId: "r1", route: { kind: "ground" } });
    expect(calls[0]?.params).toMatchObject({
      avoidTolls: "true",
      avoidFerries: "true",
      avoidHighways: "false",
      mode: "driving",
      units: "metric",
      lang: "en",
    });
    expect(calls[0]?.options).toMatchObject({ signal: expect.any(AbortSignal) });
  });

  it("sets off in the direction of travel, which is not the route's after a turn-back", async () => {
    const heading = async (speed: number | undefined) => {
      const { client, calls } = fakeClient(routeAnswer());
      const turned = session({
        lastAcceptedFix: {
          coords: ORIGIN,
          accuracy: 5,
          timestampMs: NOW,
          heading: 270,
          ...(speed !== undefined && { speed }),
        },
      });
      await service(client).request({ requestId: "r1", session: turned, origin: ORIGIN });
      return calls[0]?.params.heading;
    };
    expect(await heading(14)).toBe("270");
    // Someone standing still can set off in either direction.
    expect(await heading(0)).toBeUndefined();
    expect(await heading(undefined)).toBeUndefined();
  });

  it("takes a route that is too large for a message only where no message carries it", async () => {
    const answer = routeAnswer();
    nth(answer.routes, 0).geometry = Array.from({ length: 60_001 }, (_, i) => [
      8 + i / 100_000,
      50.11,
    ]);
    const { client } = fakeClient(answer);
    const request = { requestId: "r1", session: session(), origin: ORIGIN };
    expect(await service(client).request(request)).toMatchObject({ code: "invalid-response" });
    expect((await service(client, true).request(request))?.route).toBeDefined();
  });

  it("leaves out an alternative that is too large for a message only where one carries it", async () => {
    const answer = routeAnswer();
    const long = Array.from({ length: 60_000 }, (_, i): [number, number] => [
      8 + i / 100_000,
      50.11,
    ]);
    answer.routes.push({ ...nth(answer.routes, 0), geometry: long });
    const { client } = fakeClient(answer);
    const alternatives = async (inPage: boolean) =>
      (
        await service(client, inPage).request({
          requestId: "r1",
          session: session(),
          origin: ORIGIN,
        })
      )?.route?.alternatives.length;
    expect(await alternatives(false)).toBe(0);
    expect(await alternatives(true)).toBe(1);
  });

  it("still knows whether the driver had picked the route", async () => {
    const { client } = fakeClient(routeAnswer());
    const picked = session();
    picked.payload.startPackage.routeSelectionIntent = "userSelected";
    const outcome = await service(client).request({
      requestId: "r1",
      session: picked,
      origin: ORIGIN,
    });
    expect(outcome?.route?.routeSelectionIntent).toBe("userSelected");
  });

  it("a reroute never carries the old route's references", async () => {
    const { client } = fakeClient(routeAnswer());
    const withReferences = session();
    withReferences.payload.startPackage = {
      ...withReferences.payload.startPackage,
      signalsAlong: [120, 480],
      signalSpans: [{ from: 0, to: 3_000 }],
      landmarkReferences: [{ stepIndex: 1, category: "fuel", brand: "Aral" }],
      speedLimits: [50],
    };

    const outcome = await service(client).request({
      requestId: "r1",
      session: withReferences,
      origin: ORIGIN,
    });

    if (!outcome?.route) throw new Error("no replacement");
    expect(outcome.route).not.toHaveProperty("signalsAlong");
    expect(outcome.route).not.toHaveProperty("signalSpans");
    expect(outcome.route).not.toHaveProperty("landmarkReferences");
    expect(outcome.route).not.toHaveProperty("speedLimits");
  });

  it("follows the route the server marked active, as the browser does", async () => {
    const answer = routeAnswer();
    const marked = { ...answer.routes[0], distance: 4_200 };
    const { client } = fakeClient({ routes: [answer.routes[0], marked], activeRouteIndex: 1 });

    const outcome = await service(client).request({
      requestId: "r1",
      session: session(),
      origin: ORIGIN,
    });

    expect(outcome?.route?.route.distance).toBe(4_200);
  });

  it("pairs a successful replacement with the requested itinerary", async () => {
    const current = session();
    current.payload.progress = { alongMeters: 4000 } as never;
    current.payload.startPackage.routeProvider = "routing-osrm";
    const { client, calls } = fakeClient({ ...routeAnswer(), provider: "routing-valhalla" });
    const outcome = await service(client).request({
      requestId: "r1",
      session: current,
      origin: ORIGIN,
    });
    if (!outcome?.route) throw new Error("no replacement");
    expect(calls[0]?.params.waypoints).toBe("8.7,50.15;8.727,50.11");
    const next = applyGroundReplacement(current, outcome.route, NOW).session as GroundMobileSession;
    expect(next.payload.startPackage.routeProvider).toBe("routing-valhalla");
    expect(next.payload.startPackage.destinationWaypoints).toEqual([ORIGIN, [8.727, 50.11]]);
    expect(rerouteWaypoints({ session: next, origin: [8.701, 50.15] })).toEqual([
      [8.701, 50.15],
      [8.727, 50.11],
    ]);
  });

  it("preserves later road occurrences and adopts the exact requested remainder", async () => {
    const current = session();
    const origin: [number, number] = [0, 0];
    const a: [number, number] = [0.02, 0];
    const b: [number, number] = [0.01, 0];
    const destination: [number, number] = [0.03, 0];
    const from: [number, number] = [0.0175, 0.002];
    current.payload.startPackage.route.geometry = [origin, b, a, b, destination];
    current.payload.startPackage.destinationWaypoints = [origin, a, b, destination];
    current.payload.progress = { alongMeters: 1500 } as never;
    expect(rerouteWaypoints({ session: current, origin: from })).toEqual([from, a, b, destination]);
    current.payload.progress = { alongMeters: 2500, visitedMeters: 1500 } as never;
    expect(rerouteWaypoints({ session: current, origin: from })).toEqual([from, a, b, destination]);
    current.payload.progress = { alongMeters: 2500 } as never;
    const answer = routeAnswer();
    nth(answer.routes, 0).geometry = [from, b, destination];
    const { client, calls } = fakeClient(answer);
    const outcome = await service(client).request({
      requestId: "r1",
      session: current,
      origin: from,
    });
    if (!outcome?.route) throw new Error("no replacement");
    expect(calls[0]?.params.waypoints).toBe("0.0175,0.002;0.01,0;0.03,0");
    const next = applyGroundReplacement(current, outcome.route, NOW).session as GroundMobileSession;
    expect(next.payload.startPackage.destinationWaypoints).toEqual([from, b, destination]);
    expect(next.payload.progress).toBeNull();
    expect(rerouteWaypoints({ session: next, origin: [0.017, 0.002] })).toEqual([
      [0.017, 0.002],
      b,
      destination,
    ]);
    expect(current.payload.startPackage.destinationWaypoints).toEqual([origin, a, b, destination]);
  });

  it("reports a route-less answer rather than replacing anything", async () => {
    const { client } = fakeClient({ routes: [] });

    const outcome = await service(client).request({
      requestId: "r1",
      session: session(),
      origin: ORIGIN,
    });

    expect(outcome).toMatchObject({ code: "no-route" });
  });

  it.each([
    ["a malformed route", { routes: [{ nonsense: true }] }],
    [
      "a route with no geometry",
      { routes: [{ distance: 1, duration: 1, mode: "driving", steps: [] }] },
    ],
    [
      "a route for another mode",
      {
        routes: [
          {
            distance: 1,
            duration: 1,
            geometry: GEOMETRY,
            mode: "walking",
            steps: [{ instruction: "Walk" }],
          },
        ],
      },
    ],
  ])("keeps the old route when the server returns %s", async (_label, answer) => {
    const { client } = fakeClient(answer);

    const outcome = await service(client).request({
      requestId: "r1",
      session: session(),
      origin: ORIGIN,
    });

    expect(outcome).toMatchObject({ code: "invalid-response" });
  });

  it("reports a network failure without leaking the request", async () => {
    const { client } = fakeClient(async () => {
      throw new Error("fetch failed for https://openmapx.com/directions?waypoints=8.7,50.15");
    });

    const outcome = await service(client).request({
      requestId: "r1",
      session: session(),
      origin: ORIGIN,
    });

    expect(outcome).toMatchObject({ code: "network" });
    // A message can carry a URL with the user's coordinates in its query.
    expect(JSON.stringify(outcome)).not.toContain("50.15");
  });

  it("reports a refused mobile protocol as an update the user must install", async () => {
    const { client } = fakeClient(async () => {
      throw new ApiClientError(426, { code: "MOBILE_PROTOCOL_UNSUPPORTED" }, null);
    });

    const outcome = await service(client).request({
      requestId: "r1",
      session: session(),
      origin: ORIGIN,
    });

    expect(outcome).toMatchObject({ code: "update-required" });
  });

  it("gives up everything in flight at once, without an answer", async () => {
    const signals: AbortSignal[] = [];
    const instance = service({
      get: async (_path: string, _params: unknown, options: { signal?: AbortSignal }) => {
        if (options.signal) signals.push(options.signal);
        return new Promise((_resolve, reject) => {
          options.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        });
      },
    } as unknown as ApiClient);

    const first = instance.request({ requestId: "r1", session: session(), origin: ORIGIN });
    const second = instance.request({ requestId: "r2", session: session(), origin: ORIGIN });
    instance.abortAll();
    expect(await Promise.all([first, second])).toEqual([null, null]);

    expect(signals).toHaveLength(2);
    for (const signal of signals) expect(signal.aborted).toBe(true);
  });
});
