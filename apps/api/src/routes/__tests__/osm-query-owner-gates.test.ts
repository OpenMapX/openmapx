import Fastify from "fastify";
import { afterEach, expect, it, type Mock, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  integration: vi.fn(),
  neighborhoods: vi.fn(async (..._bbox: unknown[]) => ({ neighborhoods: [] })),
  winter: vi.fn(async (..._bbox: unknown[]) => ({ type: "FeatureCollection", features: [] })),
  cache: vi.fn(
    async (
      _key: string,
      _ttl: number,
      load: () => Promise<unknown>,
      _opts?: { ttlFor?: (value: unknown) => number },
    ) => ({ data: await load(), status: "MISS" }),
  ),
}));
vi.mock("../../integration-host", () => ({ getIntegration: mocks.integration }));
vi.mock("../../services/neighborhoods/index.js", () => ({
  fetchNeighborhoods: mocks.neighborhoods,
}));
vi.mock("../../services/winter-sports/overpass", () => ({
  fetchWinterSportsFeatures: mocks.winter,
}));
vi.mock("../../redis.js", () => ({ redis: null }));
vi.mock("../../utils/cache.js", async (original) => ({
  ...(await original<typeof import("../../utils/cache.js")>()),
  withCacheStatus: mocks.cache,
}));

import { TTL } from "../../utils/cache.js";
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

it.each(routes)(
  "%s measures a box with reversed edges by the area it covers",
  async (owner, path, plugin, acquire) => {
    const app = Fastify();
    await app.register(plugin);
    mocks.integration.mockImplementation((id: string) =>
      id === owner ? { enabled: true } : undefined,
    );
    try {
      await app.inject(`${path}?south=51.2&north=51.3&west=6.7&east=6.6`);
      expect(acquire).not.toHaveBeenCalled();
      await app.inject(`${path}?south=51.3&north=51.2&west=6.6&east=6.7`);
      expect(acquire.mock.calls[0]?.slice(0, 4)).toEqual([51.2, 6.6, 51.3, 6.7]);
    } finally {
      await app.close();
    }
  },
);

it.each(routes)(
  "%s asks for an area that covers the requested one",
  async (owner, path, plugin, acquire) => {
    const app = Fastify();
    await app.register(plugin);
    mocks.integration.mockImplementation((id: string) =>
      id === owner ? { enabled: true } : undefined,
    );
    const requested = { south: 46.5551, west: -7.3449, north: 46.5749, east: -7.3251 };
    try {
      const response = await app.inject({
        url: path,
        query: Object.fromEntries(Object.entries(requested).map(([k, v]) => [k, String(v)])),
      });
      expect(response.statusCode).toBe(200);
      const [south, west, north, east] = acquire.mock.calls[0] as unknown as number[];
      expect({ south, west, north, east }).toEqual({
        south: 46.55,
        west: -7.35,
        north: 46.58,
        east: -7.32,
      });
    } finally {
      await app.close();
    }
  },
);

it.each(routes)(
  "%s keeps a result with a failed part only briefly",
  async (owner, path, plugin, acquire) => {
    const app = Fastify();
    await app.register(plugin);
    mocks.integration.mockImplementation((id: string) =>
      id === owner ? { enabled: true } : undefined,
    );
    const ttls: (number | undefined)[] = [];
    const record: typeof mocks.cache = vi.fn(async (_key, ttl, load, opts) => {
      const data = await load();
      ttls.push(opts?.ttlFor ? opts.ttlFor(data) : ttl);
      return { data, status: "MISS" };
    });
    mocks.cache.mockImplementationOnce(record).mockImplementationOnce(record);
    const read = () => app.inject(`${path}?south=51.2&north=51.3&west=6.6&east=6.7`);
    try {
      await read();
      (acquire as unknown as Mock).mockImplementationOnce(async (...args: unknown[]) => {
        (args.at(-1) as () => void)();
        return {};
      });
      await read();
      expect(ttls).toEqual([TTL.winterSports, TTL.incomplete]);
    } finally {
      await app.close();
    }
  },
);
