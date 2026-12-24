import { setOsmQueryEngineState } from "@openmapx/core/utils/platform-endpoints";
import {
  createMockIntegrationContext,
  createRecordingReply,
  routeRequest,
} from "@openmapx/integration-framework/testing";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("@openmapx/noaa-coops-data", () => ({
  loadStations: async () => ({ stations: [{ id: "far", lat: 0, lng: 0 }], unavailable: [] }),
  findNearestStation: () => null,
}));

import { clearOsmQueryEngineCooldowns } from "../../packages/core/src/places/overpass/fallback";
import { setup } from "./index";

afterEach(() => {
  clearOsmQueryEngineCooldowns();
  setOsmQueryEngineState(null);
  vi.unstubAllGlobals();
});

const engines = [
  { serviceId: "regol-nautical", url: "http://regol:8080" },
  { serviceId: "overpass-nautical", url: "http://overpass:80" },
];

it.each([
  ["no engines", [], []],
  ["both unavailable", engines, []],
  ["local fallback", engines, [{ osmId: "node/2" }]],
] as const)("keeps harbour coordinates local with %s", async (scenario, local, facilities) => {
  setOsmQueryEngineState({
    selectionVerified: true,
    engines: [...local],
    allowPublicOverpass: true,
  });
  const urls: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    urls.push(url);
    if (scenario !== "local fallback" || !url.startsWith("http://overpass:80/"))
      return new Response(null, { status: 503 });
    return Response.json({
      elements: [{ type: "node", id: 2, lat: 53.55, lon: 9.95, tags: { "seamark:type": "berth" } }],
    });
  });
  const ctx = createMockIntegrationContext();
  setup(ctx);
  const handler = ctx.registered.routes.find((r) => r.path === "/harbor/:id")?.handler;
  if (!handler) throw new Error("Missing harbour route");
  const { reply, result } = createRecordingReply();
  await handler(routeRequest({ params: { id: "1" }, query: { lat: "53.55", lng: "9.95" } }), reply);
  expect(result.body).toMatchObject({ facilities });
  expect(urls).toEqual(local.map(({ url }) => `${url}/api/interpreter`));
});
