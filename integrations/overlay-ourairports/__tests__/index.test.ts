import {
  createMockIntegrationContext,
  routeRequest,
} from "@openmapx/integration-framework/testing";
import { describe, expect, it, vi } from "vitest";
import { setup } from "../index";
import manifest from "../manifest.json";

const store = vi.hoisted(() => ({ loaded: true }));
vi.mock("@openmapx/ourairports-data", () => ({
  startBackgroundLoad: () => () => {},
  getStore: async () => (store.loaded ? {} : null),
  queryAirportsInBbox: vi.fn(async () => [
    {
      id: 1,
      ident: "A",
      name: "Airport A",
      type: "large_airport",
      lng: 0,
      lat: 0,
      scheduledService: true,
    },
  ]),
}));
describe("airport acquisition before bbox caching", () => {
  it("caches immutable feature receipt including original required notice", async () => {
    const declared = {
      ...structuredClone(manifest),
      dataSources: manifest.dataSources.map((source) => ({
        ...source,
        attribution: "Original airport required notice",
      })),
    };
    const cached = new Map<string, unknown>();
    const ctx = createMockIntegrationContext({ manifest: declared as never });
    ctx.cache.withCache = async <T>(
      key: string,
      _ttl: number,
      load: (signal: AbortSignal) => Promise<T>,
    ) => {
      if (cached.has(key)) return cached.get(key) as T;
      const data = await load(new AbortController().signal);
      cached.set(key, data);
      return data;
    };
    setup(ctx);
    const handler = ctx.registered.routes.find((route) => route.path === "/airports")?.handler;
    if (!handler) throw new Error("Missing airport route");
    const bodies: unknown[] = [];
    const reply = {
      header() {
        return this;
      },
      send(body: unknown) {
        bodies.push(body);
        return this;
      },
    };
    const req = routeRequest({ query: { west: "-1", south: "-1", east: "1", north: "1" } });
    await handler(req, reply as never);
    const source = declared.dataSources[0];
    if (!source) throw new Error("Missing fixture source");
    source.attribution = "New registry notice";
    await handler(req, reply as never);
    const result = bodies[1] as GeoJSON.FeatureCollection;
    expect(JSON.parse(result.features[0]?.properties?._mapAttributions)[0].attributionText).toBe(
      "Original airport required notice",
    );
    expect(bodies[0]).toBe(bodies[1]);
  });
});

it("answers 503 uncached before the airport catalogue has loaded", async () => {
  store.loaded = false;
  try {
    const ctx = createMockIntegrationContext({ manifest: manifest as never });
    const load = vi.fn();
    ctx.cache.withCache = load as never;
    setup(ctx);
    const handler = ctx.registered.routes.find((route) => route.path === "/airports")?.handler;
    if (!handler) throw new Error("Missing airport route");
    const sent: { status?: number; headers: Record<string, string> } = { headers: {} };
    const reply = {
      header(name: string, value: string) {
        sent.headers[name] = value;
        return this;
      },
      status(code: number) {
        sent.status = code;
        return this;
      },
      send() {
        return this;
      },
    };
    await handler(
      routeRequest({ query: { west: "-1", south: "-1", east: "1", north: "1" } }),
      reply as never,
    );
    expect(sent.status).toBe(503);
    expect(sent.headers["Cache-Control"]).toBe("no-cache");
    expect(load).not.toHaveBeenCalled();
  } finally {
    store.loaded = true;
  }
});
