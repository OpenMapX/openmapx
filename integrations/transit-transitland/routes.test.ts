import { integrationManifestSchema, type UpstreamRuntime } from "@openmapx/integration-framework";
import {
  createMockIntegrationContext,
  fakeHttpClient,
  nth,
} from "@openmapx/integration-framework/testing";
import { expect, it, vi } from "vitest";
import { setup } from "./index";
import manifest from "./manifest.json";

const route = { onestop_id: "r-abc", route_type: 3, route_short_name: "B" };
const first = { routes: [route], meta: { after: 87, next: "https://other.invalid/?apikey=evil" } };
function fixture(pages: unknown[], apiKey = "fixture-key", requestBudget?: unknown) {
  const calls: { url: string; params: unknown; headers: unknown }[] = [];
  const denied = new Set<string>();
  const http = fakeHttpClient(({ url, options }) => {
    calls.push({ url, params: options?.params, headers: options?.headers });
    return JSON.stringify(pages.shift());
  });
  const admit = vi.fn(async () => ({ allowed: true }));
  const ctx = createMockIntegrationContext({
    id: manifest.id,
    manifest: integrationManifestSchema.parse(manifest),
    config: { apiKey, requestBudget },
    http,
  });
  let retire: () => Promise<void> = async () => {};
  setup({
    ...ctx,
    onShutdown(fn) {
      retire = fn;
    },
    upstreamRuntime: { admitSharedRequest: admit } as unknown as UpstreamRuntime,
    getDisallowedSourceIds: async () => denied,
  });
  const provider = nth(ctx.registered.transit, 0);
  const routes = provider.getRoutesForStop;
  if (!routes) throw Error("Missing registered native route lookup");
  return { provider, calls, denied, admit, read: (id = "tl:s-sample") => routes(id), retire };
}

it("discards unsolicited geometry and attribution on stop pages", async () => {
  const f = fixture([
    {
      routes: [
        {
          ...route,
          geometry: {
            type: "LineString",
            coordinates: [
              [1, 2],
              [3, 4],
            ],
            contributors: [{ sourceId: "other", name: "Other" }],
          },
        },
      ],
    },
  ]);
  expect((await f.read()).data[0]?.geometry).toBeUndefined();
});

it("uses the registered static stop lookup, following only a cursor on the original keyed service", async () => {
  const f = fixture([first, { routes: [route, { ...route, onestop_id: "r-2" }] }]);
  expect(f.provider.capabilities.routes.forStop).toBe(true);
  const response = await f.read();
  expect(response.data.map((r) => r.id)).toEqual(["tl:r-abc", "tl:r-2"]);
  expect(response.attributions).toContainEqual(
    expect.objectContaining({ sourceId: "transitland" }),
  );
  const base = { serves_stop_onestop_id: "s-sample", limit: "100", include_geometry: "false" };
  expect(f.calls.map((c) => c.params)).toEqual([base, { ...base, after: "87" }]);
  for (const call of f.calls) {
    expect(call.url).toBe("https://transit.land/api/v2/rest/routes");
    expect(call.headers).toEqual({ apikey: "fixture-key" });
  }
  expect(f.admit).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(f.admit.mock.calls)).not.toContain("fixture-key");
});

it("keeps authoritative empty and unconfigured answers separate from upstream errors", async () => {
  const empty = fixture([{ routes: [] }]);
  expect((await empty.read()).data).toEqual([]);
  const disabled = fixture([], "");
  expect((await disabled.read()).data).toEqual([]);
  expect(disabled.calls).toHaveLength(0);
  const invalid = fixture([]);
  await expect(invalid.read("tl:")).rejects.toThrow();
  expect(invalid.calls).toHaveLength(0);
});

it.each([
  [first, first],
  [first, { routes: [{}] }],
  [{ ...first, meta: { next: "untrusted" } }],
  [{ ...first, meta: { after: 1.5 } }],
])("refuses partial lists after invalid or repeated cursors or payloads", async (...pages) => {
  const f = fixture(pages);
  await expect(f.read()).rejects.toThrow();
  expect(f.calls.length).toBeLessThanOrEqual(2);
});

it("bounds page acquisition and discards truncated answers", async () => {
  const f = fixture(Array.from({ length: 10 }, (_, i) => ({ ...first, meta: { after: i + 1 } })));
  await expect(f.read()).rejects.toThrow();
  expect(f.calls).toHaveLength(5);
});

it("checks policy, retirement and quota before sending a request", async () => {
  const blocked = fixture([]);
  blocked.denied.add("transitland");
  await expect(blocked.read()).rejects.toThrow();
  expect(blocked.admit).not.toHaveBeenCalled();
  const retired = fixture([]);
  await retired.retire();
  await expect(retired.read()).rejects.toThrow();
  const exhausted = fixture([first]);
  exhausted.admit
    .mockResolvedValueOnce({ allowed: true })
    .mockResolvedValueOnce({ allowed: false });
  await expect(exhausted.read()).rejects.toThrow();
  expect(exhausted.calls).toHaveLength(1);
  expect([...blocked.calls, ...retired.calls]).toEqual([]);
});

it.each(["100", null, 0, 1.5, 100000001])(
  "never expands an invalid configured allowance %j to the default",
  (budget) => {
    expect(() => fixture([], "fixture", budget)).toThrow(/budget/i);
  },
);

it("asks for exactly the map area, and for the radius on every side of a point", async () => {
  const f = fixture([{ stops: [] }, { stops: [] }]);
  await f.provider.getStopsInBbox?.([13.3, 52.5, 13.5, 52.55]);
  // At 60° north a degree of longitude is half as long as one of latitude.
  await f.provider.getStopsNearby?.(60, 10, 1113.2);
  const boxes = f.calls.map(({ params }) => (params as { bbox: string }).bbox);
  expect(boxes[0]).toBe("13.3,52.5,13.5,52.55");
  expect(boxes[1]?.split(",").map((edge) => Number(Number(edge).toFixed(4)))).toEqual([
    9.98, 59.99, 10.02, 60.01,
  ]);
});
