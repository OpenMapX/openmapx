import { type HostIntegrationContext, setPhotonServices } from "@openmapx/integration-framework";
import {
  createMockIntegrationContext,
  fakeHttpClient,
  routeRequest,
} from "@openmapx/integration-framework/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setup as registerPhoton } from "../../geocoding-photon/index.js";
import { setup } from "../index.js";

const local = {
  photon: "https://photon.test",
  tachyon: null,
  ready: { photon: true },
  validUntilMs: Date.now() + 60_000,
};
const ok = () => Response.json({ features: [] });
const failure = (status = 503) => new Response("", { status });
const hosted = () =>
  Response.json({
    features: [
      {
        geometry: { coordinates: [2, 48] },
        properties: {
          name: "Paris",
          osm_id: 1,
          osm_type: "R",
          osm_key: "place",
          osm_value: "city",
        },
      },
    ],
  });
const id = "geocoding-photon";
function harness(mode = "outage") {
  setPhotonServices(local);
  const fetch = vi.fn<typeof globalThis.fetch>();
  const config = {
    overpassChMode: mode,
    overpassChKey: "fixture",
    overpassChPlan: "paid-approved",
    overpassChReverse: false,
  };
  const http = fakeHttpClient(async ({ url }) => {
    const response = await fetch(url);
    return {
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: await response.text(),
    };
  });
  const photon = createMockIntegrationContext({ id, config, http });
  const admitSharedRequest = vi.fn(async () => ({ allowed: true }));
  const denied = new Set<string>();
  Object.assign(photon, {
    getDisallowedSourceIds: async () => denied,
    upstreamRuntime: { admitSharedRequest, deferSharedRequests: vi.fn() },
  });
  registerPhoton(photon);
  const ctx = createMockIntegrationContext({ providerOrder: { geocoding: [id] } });
  const cache = vi.spyOn(ctx.cache, "withCache");
  ctx.getIntegrationsByDomain = () =>
    [
      {
        id,
        isBuiltIn: true,
        manifest: { id },
        config,
        providers: new Map([["geocoding", photon.registered.geocoding]]),
      },
    ] as unknown as ReturnType<HostIntegrationContext["getIntegrationsByDomain"]>;
  setup(ctx);
  const controller = new AbortController();
  async function call(query: Record<string, string>, path = "/geocode") {
    const route = ctx.registered.routes.find((r) => r.path === path);
    if (!route) throw new Error("Missing route");
    const send = vi.fn();
    const res = { send, status: vi.fn(() => ({ send })), header: vi.fn(), type: vi.fn() };
    await route.handler(routeRequest({ query, signal: controller.signal }), res);
    return res;
  }
  return { call, fetch, denied, cache, controller, admitSharedRequest };
}

afterEach(() => setPhotonServices(null));
describe("hosted Photon request boundaries", () => {
  it("uses only the explicitly named account once and omits the map bias", async () => {
    const { call, fetch, cache } = harness("manual");
    fetch.mockResolvedValueOnce(hosted());
    const res = await call({ q: "Paris Hbf", online: "overpass.ch", lat: "50", lng: "7" });
    expect(fetch).toHaveBeenCalledOnce();
    expect(String(fetch.mock.calls[0]?.[0])).toMatch(
      /^https:\/\/api\.overpass\.ch\/v1\/geocode\/api\?/,
    );
    expect(String(fetch.mock.calls[0]?.[0])).not.toContain("lat=");
    expect(res.send).toHaveBeenCalledWith([
      expect.objectContaining({ provider: id, sourceIds: ["overpass-ch-geocoding"] }),
    ]);
    expect(cache).not.toHaveBeenCalled();
    expect((await call({ q: "Paris", online: "unknown" })).status).toHaveBeenCalledWith(400);
    expect(fetch).toHaveBeenCalledOnce();
  });
  it("does not grant authority to a manual flag", async () => {
    const { call, fetch } = harness("off");
    expect((await call({ q: "Paris", online: "overpass.ch" })).status).toHaveBeenCalledWith(503);
    expect(fetch).not.toHaveBeenCalled();
  });
  it("tries both local engines first and uses one uncached hosted request", async () => {
    const { call, fetch, cache } = harness();
    setPhotonServices({
      ...local,
      tachyon: "https://tachyon.test",
      ready: { photon: true, tachyon: true },
    });
    fetch
      .mockResolvedValueOnce(failure())
      .mockResolvedValueOnce(failure(502))
      .mockResolvedValueOnce(hosted());
    const res = await call({ q: "Paris Hbf" }, "/autocomplete");
    expect(res.send).toHaveBeenCalledWith([
      expect.objectContaining({ sourceIds: ["overpass-ch-geocoding"] }),
    ]);
    expect(fetch.mock.calls.map(([url]) => new URL(String(url)).hostname)).toEqual([
      "tachyon.test",
      "photon.test",
      "api.overpass.ch",
    ]);
    expect(cache).not.toHaveBeenCalled();
  });
  it("stops when the applied service is removed during admission", async () => {
    const { call, fetch, admitSharedRequest } = harness();
    fetch.mockResolvedValueOnce(failure());
    admitSharedRequest.mockImplementationOnce(async () => {
      setPhotonServices({ photon: null, tachyon: null });
      return { allowed: true };
    });
    expect((await call({ q: "Paris" })).status).toHaveBeenCalledWith(503);
    expect(fetch).toHaveBeenCalledOnce();
  });
  it("does not turn a retry delay or an application exception into a third-party call", async () => {
    const { call, fetch, admitSharedRequest } = harness();
    fetch
      .mockResolvedValueOnce(new Response("", { status: 503, headers: { "retry-after": "60" } }))
      .mockRejectedValueOnce(new Error("invalid"));
    expect((await call({ q: "Paris" })).status).toHaveBeenCalledWith(503);
    expect((await call({ q: "Paris" })).status).toHaveBeenCalledWith(503);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(admitSharedRequest).not.toHaveBeenCalled();
  });
  it.each([200, 400, 403, 429, 500, 501])("never forwards on status %i", async (status) => {
    const { call, fetch, admitSharedRequest } = harness();
    fetch.mockResolvedValueOnce(status === 200 ? ok() : failure(status));
    await call({ q: "Paris" });
    expect(fetch).toHaveBeenCalledOnce();
    expect(admitSharedRequest).not.toHaveBeenCalled();
  });
  it("honours refusal on either bias and rejects mixed empty and outage evidence", async () => {
    const { call, fetch, admitSharedRequest } = harness();
    fetch.mockResolvedValueOnce(failure()).mockResolvedValueOnce(failure(403));
    await call({ q: "Paris", lat: "50", lng: "7" }, "/autocomplete");
    setPhotonServices({
      ...local,
      tachyon: "https://tachyon.test",
      ready: { photon: true, tachyon: true },
    });
    fetch.mockResolvedValueOnce(failure()).mockResolvedValueOnce(ok());
    await call({ q: "Paris" });
    expect(admitSharedRequest).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(4);
  });
  it.each(["removed", "stale", "unknown", "denied", "cancelled", "changed", "reverse"])(
    "does not forward when %s",
    async (reason) => {
      const { call, fetch, controller, denied } = harness();
      if (reason === "removed") setPhotonServices({ photon: null, tachyon: null });
      if (reason === "stale") setPhotonServices({ ...local, validUntilMs: 0 });
      if (reason === "unknown") setPhotonServices({ ...local, ready: {} });
      if (reason === "denied") denied.add("overpass-ch-geocoding");
      fetch.mockImplementationOnce(async () => {
        if (reason === "cancelled") controller.abort();
        if (reason === "changed") setPhotonServices({ ...local });
        return failure();
      });
      const res =
        reason === "reverse"
          ? await call({ lat: "50", lng: "7" }, "/geocode/reverse")
          : await call({ q: "Paris" });
      expect(res.status).toHaveBeenCalledWith(503);
      expect(fetch).toHaveBeenCalledTimes(reason === "removed" ? 0 : 1);
    },
  );
});
