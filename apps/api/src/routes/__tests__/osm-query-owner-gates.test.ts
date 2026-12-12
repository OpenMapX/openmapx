import Fastify from "fastify";
import { afterEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  integration: vi.fn(),
  neighborhoods: vi.fn(async () => ({ neighborhoods: [] })),
  winter: vi.fn(async () => ({ type: "FeatureCollection", features: [] })),
  cache: vi.fn(async (_key: string, _ttl: number, load: () => Promise<unknown>) => ({
    data: await load(),
    status: "MISS",
  })),
}));
vi.mock("../../integration-host", () => ({ getIntegration: mocks.integration }));
vi.mock("../../services/neighborhoods/index.js", () => ({
  fetchNeighborhoods: mocks.neighborhoods,
}));
vi.mock("../../services/winter-sports/overpass", () => ({
  fetchWinterSportsFeatures: mocks.winter,
}));
vi.mock("../../utils/cache.js", () => ({
  round: (x: number) => x,
  TTL: { winterSports: 1 },
  withCacheStatus: mocks.cache,
}));

import { neighborhoodsRoute } from "../neighborhoods";
import { winterSportsRoute } from "../winter-sports";

afterEach(() => vi.clearAllMocks());
const routes = [
  ["geocoding", "/neighborhoods", neighborhoodsRoute, mocks.neighborhoods],
  ["overlay-winter-sports", "/winter-sports/features", winterSportsRoute, mocks.winter],
] as const;
it.each(routes)(
  "%s gates its core route before cache or acquisition",
  async (owner, path, plugin, acquire) => {
    const app = Fastify();
    await app.register(plugin);
    try {
      for (const disabled of [undefined, { enabled: false }]) {
        mocks.integration.mockReturnValue(disabled);
        const response = await app.inject(`${path}?south=51.2&north=51.3&west=6.6&east=6.7`);
        // As the integration route dispatcher answers for a disabled integration.
        expect(response.statusCode).toBe(404);
        expect(response.json()).toEqual({ error: "Not found" });
        expect(acquire).not.toHaveBeenCalled();
        expect(mocks.cache).not.toHaveBeenCalled();
      }
      mocks.integration.mockReturnValue({ enabled: true });
      expect((await app.inject(`${path}?south=51.2&north=51.3&west=6.6&east=6.7`)).statusCode).toBe(
        200,
      );
      expect(mocks.integration).toHaveBeenLastCalledWith(owner);
      expect(acquire).toHaveBeenCalledOnce();
    } finally {
      await app.close();
    }
  },
);

it.each(routes)(
  "%s refuses acquisition when disabled during a cache miss",
  async (owner, path, plugin, acquire) => {
    const app = Fastify();
    await app.register(plugin);
    try {
      let enabled = true;
      mocks.integration.mockImplementation((id: string) => ({ enabled: enabled && id === owner }));
      const lookup = Promise.withResolvers<void>();
      const miss = Promise.withResolvers<void>();
      mocks.cache.mockImplementationOnce(async (_key, _ttl, load) => {
        lookup.resolve();
        await miss.promise;
        return { data: await load(), status: "MISS" };
      });
      const pending = app
        .inject({ method: "GET", url: `${path}?south=51.2&north=51.3&west=6.6&east=6.7` })
        .then((response) => response);
      await lookup.promise;
      enabled = false;
      miss.resolve();
      const response = await pending;
      expect(acquire).not.toHaveBeenCalled();
      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: "Not found" });
    } finally {
      await app.close();
    }
  },
);
