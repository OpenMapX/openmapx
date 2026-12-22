import {
  getOsmQueryEngineState,
  setOsmQueryEngineState,
} from "@openmapx/core/utils/osm-query-state";
import { afterEach, expect, it, vi } from "vitest";
import {
  createDirectionsResult,
  createRoutingHandlerEnvironment,
  createRoutingTestReply,
} from "./support/routing-handler-contract";

afterEach(() => setOsmQueryEngineState(null));

const area = {
  outer: [
    [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
      [0, 0],
    ],
  ],
  exclusions: [],
} as const;
function environment(mode: string, coverage = false) {
  const local = vi.fn(async () => createDirectionsResult());
  const hosted = vi.fn(async () => createDirectionsResult());
  const ctx = createRoutingHandlerEnvironment({
    routingProviders: [
      {
        integrationId: "routing-osrm",
        providerId: "osrm",
        getRoute: local,
        ...(coverage ? { getCoverage: () => [area] } : {}),
      },
      {
        integrationId: "routing-valhalla",
        providerId: "overpass-ch-routing",
        getRoute: hosted,
        overpassChMode: mode,
      },
    ],
  });
  const request = async (signal?: AbortSignal) => {
    const reply = createRoutingTestReply();
    await ctx.getHandler("/directions")(
      { signal, query: { waypoints: "6,50;6.1,50.2", mode: "driving" } },
      reply,
    );
    return reply;
  };
  return { local, hosted, request };
}

it.each([400, 401, 403, 429, 302])(
  "does not convert a %s response into an outage",
  async (status) => {
    const { local, hosted, request } = environment("outage");
    local.mockRejectedValueOnce(Object.assign(new Error("failure"), { status }));
    await request();
    expect(local).toHaveBeenCalledOnce();
    expect(hosted).not.toHaveBeenCalled();
  },
);
it("never infers an outage from an empty route or generic adapter error", async () => {
  const { local, hosted, request } = environment("outage");
  await request();
  local.mockRejectedValueOnce(new Error("unsupported"));
  await request();
  expect(hosted).not.toHaveBeenCalled();
});
it.each([
  new DOMException("deadline", "TimeoutError"),
  Object.assign(new Error("upstream"), { status: 503 }),
])("permits one approved outage transfer for %s", async (error) => {
  const { local, hosted, request } = environment("outage");
  local.mockRejectedValueOnce(error);
  expect((await request()).code).toBe(200);
  expect(hosted).toHaveBeenCalledOnce();
});
it("stops a transfer after caller cancellation", async () => {
  const { local, hosted, request } = environment("outage");
  const controller = new AbortController();
  local.mockImplementationOnce(async () => {
    controller.abort();
    throw new DOMException("", "TimeoutError");
  });
  await request(controller.signal);
  expect(hosted).not.toHaveBeenCalled();
});
it("rejects even fresh OSM input inventory as proof of the OSRM graph", async () => {
  const { hosted, request } = environment("coverage", true);
  const state = { selectionVerified: true, allowPublicOverpass: false, engines: [] };
  setOsmQueryEngineState({ ...state, coverageExpiresAt: 0 });
  await request();
  expect(hosted).not.toHaveBeenCalled();
  setOsmQueryEngineState({ ...state, coverageExpiresAt: Date.now() + 60_000 });
  await request();
  expect(hosted).not.toHaveBeenCalled();
});

function managed(mode: string, mixed = false) {
  const calls: string[] = [];
  let generation = "first";
  const expected = {
    state: "verified" as const,
    serviceId: "valhalla" as const,
    polygons: [area],
    artifactDigest: "a".repeat(64),
    boundaryDigest: "b".repeat(64),
    generation,
    expiresAt: Date.now() + 60_000,
  };
  const confirm = vi.fn(async () => generation === expected.generation);
  const local = vi.fn(async () => {
    calls.push("local");
    return createDirectionsResult();
  });
  const hosted = vi.fn(async () => {
    calls.push("hosted");
    return createDirectionsResult();
  });
  setOsmQueryEngineState({
    selectionVerified: true,
    allowPublicOverpass: false,
    engines: [],
    coverageExpiresAt: Date.now() + 60_000,
    observeCoverage: async () => expected,
    confirmServingGeneration: confirm,
  });
  const ctx = createRoutingHandlerEnvironment({
    routingProviders: [
      {
        integrationId: "routing-valhalla",
        providerId: "valhalla",
        managedValhallaEndpoint: "http://openmapx-valhalla:8002",
        overpassChMode: mode,
        getRoute: local,
      },
      ...(mixed ? [{ integrationId: "routing-osrm", providerId: "osrm", getRoute: local }] : []),
      {
        integrationId: "routing-valhalla",
        providerId: "overpass-ch-routing",
        getRoute: hosted,
        overpassChMode: mode,
      },
    ],
  });
  return {
    calls,
    local,
    hosted,
    confirm,
    change: () => {
      generation = "second";
    },
    request: async (waypoints: string, provider?: string) => {
      const reply = createRoutingTestReply();
      await ctx.getHandler("/directions")(
        { query: { waypoints, mode: "driving", ...(provider && { provider }) } },
        reply,
      );
      return reply;
    },
  };
}
it.each([
  ["0.2,0.2;0.4,0.4", ["local"]],
  ["2,2;0.4,0.4", ["local", "hosted"]],
  ["0.2,0.2;2,2;0.4,0.4", ["local", "hosted"]],
  ["0.2,0.2;2,2", ["local", "hosted"]],
  ["2,2;3,3", ["hosted"]],
] as const)("checks every stop on %s against the serving graph", async (waypoints, expected) => {
  const { request, calls } = managed("coverage");
  await request(waypoints);
  expect(calls).toEqual(expected);
});
it("an applicable unconfirmed OSRM still receives the request locally", async () => {
  const { request, calls } = managed("coverage", true);
  await request("2,2;3,3");
  expect(calls).toEqual(["local"]);
});
it("delivers an OSRM answer when the previously observed Valhalla goes down", async () => {
  const { request, hosted, local, confirm } = managed("coverage", true);
  local.mockRejectedValueOnce(new DOMException("deadline", "TimeoutError"));
  confirm.mockResolvedValue(false);
  const reply = await request("0.2,0.2;0.4,0.4");
  expect(reply.code).toBe(200);
  expect(reply.body).toMatchObject({ provider: "routing-osrm" });
  expect(hosted).not.toHaveBeenCalled();
});
it.each(["outage", "coverage-and-outage"])(
  "delivers an approved %s answer when the failed graph cannot be probed",
  async (mode) => {
    const { request, hosted, local, confirm } = managed(mode);
    local.mockRejectedValueOnce(Object.assign(Error("down"), { status: 503 }));
    confirm.mockResolvedValue(false);
    const reply = await request("0.2,0.2;0.4,0.4");
    expect(reply.code).toBe(200);
    expect(hosted).toHaveBeenCalledOnce();
  },
);
it("keeps a confirmed graph across a refresh of the staged inventory", async () => {
  const { request, local, confirm } = managed("coverage");
  local.mockImplementationOnce(async () => {
    setOsmQueryEngineState({ ...getOsmQueryEngineState(), extractCoverage: [area] });
    return createDirectionsResult();
  });
  expect((await request("0.2,0.2;0.4,0.4")).code).toBe(200);
  expect(confirm).toHaveBeenCalledOnce();
});
it.each([{ selectionVerified: false }, { policyRevision: () => "changed" }])(
  "blocks a transfer if a refresh changes selection or permission (%o)",
  async (change) => {
    const { request, local, hosted } = managed("coverage");
    local.mockImplementationOnce(async () => {
      setOsmQueryEngineState({ ...getOsmQueryEngineState(), ...change });
      return createDirectionsResult();
    });
    expect((await request("0.2,0.2;2,2")).code).not.toBe(200);
    expect(hosted).not.toHaveBeenCalled();
  },
);
it.each(["0.2,0.2;2,2", "0.2,0.2;0.4,0.4"])(
  "does not deliver a stale local answer or dispatch after activation during %s",
  async (points) => {
    const { request, calls, local, change } = managed("coverage");
    local.mockImplementationOnce(async () => {
      calls.push("local");
      change();
      return createDirectionsResult();
    });
    expect((await request(points)).code).not.toBe(200);
    expect(calls).toEqual(["local"]);
  },
);
it("discards a hosted result returned after an activation", async () => {
  const { request, hosted, change } = managed("coverage-and-outage");
  hosted.mockImplementationOnce(async () => {
    change();
    return createDirectionsResult();
  });
  expect((await request("2,2;3,3")).code).not.toBe(200);
});
it("cannot promote a pinned or denied local call", async () => {
  const { request, calls, local } = managed("coverage");
  await request("0.2,0.2;2,2", "routing-valhalla");
  local.mockRejectedValueOnce(Object.assign(Error("denied"), { status: 403 }));
  await request("0.2,0.2;2,2");
  expect(calls).toEqual(["local"]);
});
