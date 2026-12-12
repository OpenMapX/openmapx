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
  "%s checks its owner before cache lookup and again on a miss",
  async (owner, path, plugin, acquire) => {
    const app = Fastify();
    await app.register(plugin);
    const request = () => app.inject(`${path}?south=51.2&north=51.3&west=6.6&east=6.7`);
    let integration: { enabled: boolean } | undefined;
    mocks.integration.mockImplementation((id: string) => (id === owner ? integration : undefined));
    try {
      for (integration of [undefined, { enabled: false }]) {
        expect((await request()).statusCode).toBe(404);
        expect(mocks.cache).not.toHaveBeenCalled();
        expect(acquire).not.toHaveBeenCalled();
      }

      integration = { enabled: true };
      mocks.cache.mockImplementationOnce(async (_key, _ttl, load) => {
        integration = { enabled: false };
        return { data: await load(), status: "MISS" };
      });
      expect((await request()).statusCode).toBe(404);
      expect(acquire).not.toHaveBeenCalled();

      integration = { enabled: true };
      expect((await request()).statusCode).toBe(200);
      expect(acquire).toHaveBeenCalled();
    } finally {
      await app.close();
    }
  },
);
