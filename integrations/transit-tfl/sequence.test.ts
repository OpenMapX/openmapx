import { integrationManifestSchema, type UpstreamRuntime } from "@openmapx/integration-framework";
import {
  createMockIntegrationContext,
  fakeHttpClient,
  nth,
} from "@openmapx/integration-framework/testing";
import { expect, it, vi } from "vitest";
import { setup } from "./index";
import manifest from "./manifest.json";

function branch(ids: string[]) {
  return { stopPoint: ids.map((id) => ({ id, name: `Station ${id}`, lat: 51.5, lon: -0.1 })) };
}
function fixture(pages: unknown[]) {
  const calls: string[] = [];
  const http = fakeHttpClient(({ url }) => {
    calls.push(new URL(url).pathname);
    return JSON.stringify(pages.shift());
  });
  const admit = vi.fn(async () => ({ allowed: true }));
  const ctx = createMockIntegrationContext({
    id: manifest.id,
    manifest: integrationManifestSchema.parse(manifest),
    config: { apiKey: "fixture" },
    http,
  });
  setup({ ...ctx, upstreamRuntime: { admitSharedRequest: admit } as unknown as UpstreamRuntime });
  const provider = nth(ctx.registered.transit, 0);
  const read = provider.getRouteStops;
  if (!read) throw Error("No TfL sequence registration");
  return {
    calls,
    admit,
    probe: nth(ctx.registered.healthChecks, 0),
    read: (hint?: string) => read("tfl:central", hint),
  };
}

it("resolves inbound-only stops and preserves repeat visits to a stop", async () => {
  const f = fixture([
    { stopPointSequences: [branch(["A", "B"])] },
    { stopPointSequences: [branch(["B", "C", "B"])] },
  ]);
  const response = await f.read("tfl:C");
  expect(response.data.map((s) => s.id)).toEqual(["tfl:B", "tfl:C", "tfl:B"]);
  expect(response.attributions).toContainEqual(expect.objectContaining({ sourceId: "tfl" }));
  expect(f.calls).toEqual([
    "/Line/central/Route/Sequence/outbound",
    "/Line/central/Route/Sequence/inbound",
  ]);
  expect(f.admit).toHaveBeenCalledTimes(2);
});

it("uses the ordered route containing the hint rather than the first branch", async () => {
  const page = {
    stopPointSequences: [branch(["A", "B"]), branch(["B", "C"]), branch(["B", "D"])],
    orderedLineRoutes: [{ naptanIds: ["A", "B", "C"] }, { naptanIds: ["A", "B", "D"] }],
  };
  const f = fixture([page]);
  expect((await f.read("tfl:D")).data.map((s) => s.id)).toEqual(["tfl:A", "tfl:B", "tfl:D"]);
  expect(f.calls).toHaveLength(1);
});

it("does not describe arbitrary fragments as a complete line", async () => {
  const page = { stopPointSequences: [branch(["A", "B"]), branch(["B", "C"])] };
  const f = fixture([page, page]);
  expect((await f.read()).data).toEqual([]);
});

it("rejects unknown stop references along the selected route", async () => {
  const f = fixture([
    {
      stopPointSequences: [branch(["A", "B"])],
      orderedLineRoutes: [{ naptanIds: ["A", "X", "B"] }],
    },
  ]);
  await expect(f.read("tfl:A")).rejects.toThrow();
});

it("requires a real matching result for the fixed health probe", async () => {
  const f = fixture([
    {},
    { message: "error" },
    { matches: [] },
    { matches: [{ id: "A", name: "Unrelated", lat: 51.5, lon: -0.1 }] },
    { matches: [{ id: "B", name: "Victoria Station", lat: 51.5, lon: -0.1 }] },
  ]);
  for (let i = 0; i < 4; i++)
    expect(await f.probe()).toEqual({ status: "down", error: "TfL probe unavailable" });
  expect(await f.probe()).toEqual({ status: "up" });
});

it("keeps named stops in one-based order without fabricating a partial position", async () => {
  const f = fixture([
    {
      stopPointSequences: [
        {
          stopPoint: [
            { id: "A", name: "A", lat: 51.5 },
            { id: "B", name: "B", lon: null },
          ],
        },
      ],
    },
  ]);
  const stops = (await f.read()).data;
  for (const stop of stops) {
    expect(stop).not.toHaveProperty("lat");
    expect(stop).not.toHaveProperty("lng");
    expect(stop.contributors).toContainEqual(expect.objectContaining({ sourceId: "tfl" }));
  }
  expect(stops).toMatchObject([
    { id: "tfl:A", name: "A", sequence: 1 },
    { id: "tfl:B", name: "B", sequence: 2 },
  ]);
});
