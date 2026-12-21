import { setOsmQueryEngineState } from "@openmapx/core/utils/osm-query-state";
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
it("requires a fresh geographic gap to authorize a coverage transfer", async () => {
  const { hosted, request } = environment("coverage", true);
  const state = { selectionVerified: true, allowPublicOverpass: false, engines: [] };
  setOsmQueryEngineState({ ...state, coverageExpiresAt: 0 });
  await request();
  expect(hosted).not.toHaveBeenCalled();
  setOsmQueryEngineState({ ...state, coverageExpiresAt: Date.now() + 60_000 });
  await request();
  expect(hosted).toHaveBeenCalledOnce();
});
