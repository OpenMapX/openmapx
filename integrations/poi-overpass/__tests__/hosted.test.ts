import { setOsmQueryEngineState } from "@openmapx/core/utils/osm-query-state";
import { integrationManifestSchema } from "@openmapx/integration-framework";
import { createMockIntegrationContext } from "@openmapx/integration-framework/testing";
import { afterEach, expect, it, vi } from "vitest";
import { setup } from "../index";
import manifest from "../manifest.json";

const bbox = { west: 1, south: 1, east: 2, north: 2 };
afterEach(() => setOsmQueryEngineState(null));
function environment(mode: string, status: number) {
  const ctx = createMockIntegrationContext({
    id: manifest.id,
    manifest: integrationManifestSchema.parse(manifest),
    config: { overpassChMode: mode, overpassChKey: "poi-key", overpassChPlan: "paid-approved" },
  });
  const post = vi.fn(async () => ({
    status: 200,
    body: JSON.stringify({
      elements: [{ type: "node", id: 12, lat: 1, lon: 1, tags: { name: "Museum" } }],
    }),
    headers: {},
  }));
  const engine = vi.fn(async () => Response.json({ elements: [] }, { status }));
  setOsmQueryEngineState({
    selectionVerified: true,
    allowPublicOverpass: true,
    engines: [{ serviceId: "overpass", url: "http://overpass:80" }],
    dispatch: engine,
  });
  const runtime = {
    acquireLease: async () => ({ token: "lease" }),
    releaseLease: async () => {},
    admitSharedRequest: async () => ({ allowed: true }),
    deferSharedRequests: async () => {},
  };
  Object.assign(ctx, {
    http: { postText: post },
    getDisallowedSourceIds: async () => new Set(),
    upstreamRuntime: runtime,
  });
  setup(ctx);
  return {
    post,
    engine,
    search: (signal?: AbortSignal) =>
      ctx.registered.poiSearch[0]?.searchText?.("Museum", bbox, { signal }),
  };
}
it.each([200, 400, 401, 403, 429, 302])(
  "does not promote a local %i response to hosted",
  async (status) => {
    const { post, engine, search } = environment("outage", status);
    if (status === 200) await search();
    else await expect(search()).rejects.toThrow();
    expect(engine).toHaveBeenCalledOnce();
    expect(post).not.toHaveBeenCalled();
  },
);
it("sends a single scoped interpreter request during an approved outage", async () => {
  const { post, engine, search } = environment("outage", 503);
  await expect(search()).resolves.toMatchObject({
    results: [{ contributors: [{ sourceId: "overpass-ch-poi" }] }],
  });
  expect(engine).toHaveBeenCalledOnce();
  expect(post).toHaveBeenCalledWith(
    "https://api.overpass.ch/v1/interpreter",
    expect.stringMatching(/^data=/),
    expect.objectContaining({
      redirect: "error",
      headers: { "X-API-Key": "poi-key", "Content-Type": "application/x-www-form-urlencoded" },
    }),
  );
});
it("does not turn a cancellation into an outage", async () => {
  const { post, engine, search } = environment("outage", 503);
  const controller = new AbortController();
  engine.mockImplementationOnce(async () => {
    controller.abort();
    throw new DOMException("", "TimeoutError");
  });
  await expect(search(controller.signal)).rejects.toBe(controller.signal.reason);
  expect(post).not.toHaveBeenCalled();
});
it("never treats a local outage as a coverage gap", async () => {
  const { post, search } = environment("coverage", 503);
  await expect(search()).rejects.toThrow();
  expect(post).not.toHaveBeenCalled();
});
