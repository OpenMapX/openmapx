import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const supplier = vi.hoisted(() => ({ enabled: true }));
vi.mock("../../integration-host.js", () => ({ getIntegration: () => supplier }));

// Mock elevation service

const mockGetElevation = vi.fn();

vi.mock("../../services/elevation.service.js", () => ({
  elevationService: { getElevation: mockGetElevation },
}));

// Mock cache

vi.mock("../../utils/cache.js", () => ({
  withCache: vi.fn((_key: string, _ttl: number, fn: () => unknown) => fn()),
  hashKey: vi.fn((...args: unknown[]) => JSON.stringify(args)),
  TTL: { elevation: 86400 },
}));

// App setup

let app: FastifyInstance;

beforeAll(async () => {
  const { elevationRoute } = await import("../elevation.js");
  app = Fastify({ logger: false });
  await app.register(elevationRoute);
  await app.ready();
});

afterAll(async () => {
  await app?.close();
});

beforeEach(() => {
  supplier.enabled = true;
  vi.stubEnv("VALHALLA_HEIGHT_CONTROLLED_ENDPOINT", "https://height.example");
  vi.stubEnv("VALHALLA_API_KEY", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

// Fixtures

const VALID_COORDINATES: [number, number][] = [
  [13.37, 52.52],
  [13.38, 52.53],
  [13.39, 52.54],
];

const MOCK_ELEVATION_RESULT = {
  elevations: [34, 38, 42],
  totalAscent: 8,
  totalDescent: 0,
  minElevation: 34,
  maxElevation: 42,
};

// Tests

describe("POST /elevation", () => {
  it("uses only the height server and path for cache identity across key rotations", async () => {
    const { hashKey } = await import("../../utils/cache.js");
    mockGetElevation.mockResolvedValue(MOCK_ELEVATION_RESULT);
    for (const key of ["first/key", "replacement"]) {
      vi.stubEnv("VALHALLA_API_KEY", key);
      const res = await app.inject({
        method: "POST",
        url: "/elevation",
        payload: { coordinates: VALID_COORDINATES },
      });
      expect(res.statusCode).toBe(200);
      expect(hashKey).toHaveBeenLastCalledWith("cache:elevation:v4", {
        endpoint: "https://height.example/height",
        coords: VALID_COORDINATES,
        dist: undefined,
      });
    }
  });

  it.each(["https://name:pass@height.example", "https://height.example?api_key=embedded"])(
    "rejects credentials embedded in the base URL before cache lookup (%s)",
    async (url) => {
      vi.stubEnv("VALHALLA_HEIGHT_CONTROLLED_ENDPOINT", url);
      const { hashKey } = await import("../../utils/cache.js");
      const res = await app.inject({
        method: "POST",
        url: "/elevation",
        payload: { coordinates: VALID_COORDINATES },
      });
      expect(res.statusCode).toBe(503);
      expect(hashKey).not.toHaveBeenCalled();
      expect(mockGetElevation).not.toHaveBeenCalled();
    },
  );

  it("skips remote sampling when the supplier disclosure is disabled", async () => {
    supplier.enabled = false;
    vi.stubEnv("VALHALLA_HEIGHT_CONTROLLED_ENDPOINT", "https://api.stadiamaps.com");
    vi.stubEnv("VALHALLA_API_KEY", "synthetic");
    const { withCache } = await import("../../utils/cache.js");
    const res = await app.inject({
      method: "POST",
      url: "/elevation",
      payload: { coordinates: VALID_COORDINATES },
    });
    expect(res.statusCode).toBe(503);
    expect(withCache).not.toHaveBeenCalled();
    expect(mockGetElevation).not.toHaveBeenCalled();
  });

  it("returns 503 without consulting the cache when height sampling is unconfigured", async () => {
    vi.stubEnv("VALHALLA_HEIGHT_CONTROLLED_ENDPOINT", "");
    const { withCache } = await import("../../utils/cache.js");
    const res = await app.inject({
      method: "POST",
      url: "/elevation",
      payload: { coordinates: VALID_COORDINATES },
    });
    expect(res.statusCode).toBe(503);
    expect(withCache).not.toHaveBeenCalled();
    expect(mockGetElevation).not.toHaveBeenCalled();
  });

  it("returns 200 with elevation data for valid body", async () => {
    mockGetElevation.mockResolvedValue(MOCK_ELEVATION_RESULT);

    const res = await app.inject({
      method: "POST",
      url: "/elevation",
      payload: { coordinates: VALID_COORDINATES },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toEqual(MOCK_ELEVATION_RESULT);
    expect(mockGetElevation).toHaveBeenCalledWith(VALID_COORDINATES, undefined, {
      url: "https://height.example/height",
      managed: false,
    });
    expect(res.headers["cache-control"]).toBe("private, no-store");
  });

  it("returns 400 when coordinates is missing", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/elevation",
      payload: {},
    });

    expect(res.statusCode).toBe(400);
  });

  it("returns 400 when fewer than 2 coordinates", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/elevation",
      payload: { coordinates: [[13.37, 52.52]] },
    });

    expect(res.statusCode).toBe(400);
  });

  it("passes routeDistance to the service when provided", async () => {
    mockGetElevation.mockResolvedValue(MOCK_ELEVATION_RESULT);

    await app.inject({
      method: "POST",
      url: "/elevation",
      payload: { coordinates: VALID_COORDINATES, routeDistance: 1500 },
    });

    expect(mockGetElevation).toHaveBeenCalledWith(VALID_COORDINATES, 1500, {
      url: "https://height.example/height",
      managed: false,
    });
  });

  it("returns 502 when elevation service returns null", async () => {
    mockGetElevation.mockResolvedValue(null);

    const res = await app.inject({
      method: "POST",
      url: "/elevation",
      payload: { coordinates: VALID_COORDINATES },
    });

    expect(res.statusCode).toBe(502);
    const body = res.json();
    expect(body.error).toBe("Elevation data unavailable");
  });

  it("returns 502 when elevation service throws", async () => {
    mockGetElevation.mockRejectedValue(new Error("Service error"));

    const res = await app.inject({
      method: "POST",
      url: "/elevation",
      payload: { coordinates: VALID_COORDINATES },
    });

    expect(res.statusCode).toBe(502);
    const body = res.json();
    expect(body.error).toBe("Elevation data unavailable");
  });

  it("returns 400 for invalid coordinate format", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/elevation",
      payload: {
        coordinates: [
          ["a", "b"],
          [13.38, 52.53],
        ],
      },
    });

    expect(res.statusCode).toBe(400);
  });
});

it("serializes captured height receipts and separates historical cache entries", async () => {
  const receipt = { sourceId: "height", name: "Height", attributionText: "Captured notice" };
  mockGetElevation.mockResolvedValue({
    points: [
      { distance: 0, elevation: 1 },
      { distance: 50, elevation: 2 },
    ],
    interval: 50,
    contributors: [receipt],
    contributorCoverage: "partial",
  });
  const response = await app.inject({
    method: "POST",
    url: "/elevation",
    payload: { coordinates: VALID_COORDINATES },
  });
  expect(response.json().contributors).toEqual([receipt]);
  expect(response.json().contributorCoverage).toBe("partial");
  const { hashKey } = await import("../../utils/cache.js");
  expect(hashKey).toHaveBeenCalledWith(
    "cache:elevation:v4",
    expect.objectContaining({ endpoint: "https://height.example/height" }),
  );
});
