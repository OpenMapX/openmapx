import { setOsmQueryEngineState } from "@openmapx/core/utils/platform-endpoints";
import {
  createMockIntegrationContext,
  createRecordingReply,
  routeRequest,
} from "@openmapx/integration-framework/testing";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("@openmapx/noaa-coops-data", () => ({
  loadStations: async () => [{ id: "far", lat: 0, lng: 0 }],
  findNearestStation: () => null,
}));

import { setup } from "./index";

afterEach(() => {
  setOsmQueryEngineState(null);
  vi.unstubAllGlobals();
});
async function readHarbor() {
  const ctx = createMockIntegrationContext();
  setup(ctx);
  const handler = ctx.registered.routes.find((r) => r.path === "/harbor/:id")?.handler;
  if (!handler) throw new Error("Missing harbour route");
  const { reply, result } = createRecordingReply();
  await handler(routeRequest({ params: { id: "1" }, query: { lat: "53.55", lng: "9.95" } }), reply);
  return result.body;
}
it("nautical walks local engines only and makes no request without an engine", async () => {
  setOsmQueryEngineState({
    selectionVerified: true,
    engines: [
      { serviceId: "regol-nautical", url: "http://regol:8080" },
      { serviceId: "overpass-nautical", url: "http://overpass:80" },
    ],
    allowPublicOverpass: true,
  });
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(
      Response.json({
        elements: [
          { type: "node", id: 2, lat: 53.55, lon: 9.95, tags: { "seamark:type": "berth" } },
        ],
      }),
    );
  vi.stubGlobal("fetch", fetchMock);
  expect(await readHarbor()).toMatchObject({ facilities: [{ osmId: "node/2" }] });
  expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
    "http://regol:8080/api/interpreter",
    "http://overpass:80/api/interpreter",
  ]);
  setOsmQueryEngineState({ selectionVerified: true, engines: [], allowPublicOverpass: true });
  fetchMock.mockClear();
  expect(await readHarbor()).toMatchObject({ facilities: [] });
  expect(fetchMock).not.toHaveBeenCalled();
});
