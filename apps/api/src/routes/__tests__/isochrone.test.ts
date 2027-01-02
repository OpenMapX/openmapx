import { RoutingAdmissionDeniedError } from "@integrations/routing/provider-admission";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

// Mock isochrone factory

const mockIsochrone = vi.fn();
const mockGetIsochroneProvider = vi.fn<
  () => { integrationId: string; isochrone: typeof mockIsochrone } | null
>(() => ({ integrationId: "routing-acme", isochrone: mockIsochrone }));

vi.mock("../../services/isochrone/factory.js", () => ({
  getIsochroneProvider: () => mockGetIsochroneProvider(),
}));

// Mock cache

vi.mock("../../utils/cache.js", () => ({
  withCache: vi.fn((_key: string, _ttl: number, fn: () => unknown) => fn()),
  hashKey: vi.fn((...args: unknown[]) => JSON.stringify(args)),
  round: vi.fn((n: number, d: number) => {
    const f = 10 ** d;
    return Math.round(n * f) / f;
  }),
  TTL: { isochrone: 3600, isochroneLive: 30 },
}));

// App setup

let app: FastifyInstance;

beforeAll(async () => {
  const { isochroneRoute } = await import("../isochrone.js");
  app = Fastify({ logger: false });
  await app.register(isochroneRoute);
  await app.ready();
});

afterAll(async () => {
  await app?.close();
});

afterEach(() => {
  vi.clearAllMocks();
});

// Fixtures

const VALID_PARAMS = {
  lat: "52.52",
  lng: "13.37",
  mode: "driving",
  contours: "5,10,15",
};

const MOCK_ISOCHRONE_RESULT = {
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      properties: { contour: 5 },
      geometry: { type: "Polygon", coordinates: [[[13.37, 52.52]]] },
    },
  ],
};

function qs(params: Record<string, string>): string {
  return new URLSearchParams(params).toString();
}

// Tests

describe("GET /isochrone", () => {
  it("returns 200 with isochrone data for all valid params", async () => {
    mockIsochrone.mockResolvedValue(MOCK_ISOCHRONE_RESULT);

    const res = await app.inject({
      method: "GET",
      url: `/isochrone?${qs(VALID_PARAMS)}`,
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toEqual(MOCK_ISOCHRONE_RESULT);
    expect(res.headers["cache-control"]).toBe("private, no-store");
  });

  it("passes sorted contour minutes to provider", async () => {
    mockIsochrone.mockResolvedValue(MOCK_ISOCHRONE_RESULT);

    await app.inject({
      method: "GET",
      url: `/isochrone?${qs({ ...VALID_PARAMS, contours: "15,5,10" })}`,
    });

    expect(mockIsochrone).toHaveBeenCalledWith([13.37, 52.52], "driving", [5, 10, 15]);
  });

  it("returns 400 for invalid lat", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/isochrone?${qs({ ...VALID_PARAMS, lat: "abc" })}`,
    });

    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.error).toBe("lat and lng must be valid numbers");
  });

  it("returns 400 for invalid lng", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/isochrone?${qs({ ...VALID_PARAMS, lng: "xyz" })}`,
    });

    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.error).toBe("lat and lng must be valid numbers");
  });

  it("returns 400 for invalid mode", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/isochrone?${qs({ ...VALID_PARAMS, mode: "flying" })}`,
    });

    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.error).toContain("Invalid mode");
  });

  it("returns 400 when no positive contours provided", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/isochrone?${qs({ ...VALID_PARAMS, contours: "0,-5,abc" })}`,
    });

    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.error).toBe("contours must contain at least one positive number");
  });

  it("returns 400 when more than 4 contours", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/isochrone?${qs({ ...VALID_PARAMS, contours: "5,10,15,20,25" })}`,
    });

    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.error).toBe("Maximum 4 contours per request");
  });

  it("returns the engine budget refusal without caching it", async () => {
    mockIsochrone.mockRejectedValueOnce(new RoutingAdmissionDeniedError(42));
    const res = await app.inject({ method: "GET", url: `/isochrone?${qs(VALID_PARAMS)}` });
    expect(res.statusCode).toBe(429);
    expect(res.headers["retry-after"]).toBe("42");
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("returns 502 with no-cache on upstream error", async () => {
    mockIsochrone.mockRejectedValue(new Error("Valhalla timeout"));

    const res = await app.inject({
      method: "GET",
      url: `/isochrone?${qs(VALID_PARAMS)}`,
    });

    expect(res.statusCode).toBe(502);
    const body = res.json();
    expect(body.error).toBe("Isochrone service unavailable");
    expect(res.headers["cache-control"]).toBe("no-cache");
  });

  it("answers 503 when no engine offers isochrones", async () => {
    mockGetIsochroneProvider.mockReturnValueOnce(null);

    const res = await app.inject({
      method: "GET",
      url: `/isochrone?${qs(VALID_PARAMS)}`,
    });

    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: "Isochrone service unavailable" });
    expect(res.headers["cache-control"]).toBe("no-cache");
    expect(mockIsochrone).not.toHaveBeenCalled();
  });

  it("keeps each engine's isochrones apart in the cache", async () => {
    const { hashKey } = await import("../../utils/cache.js");
    mockIsochrone.mockResolvedValue(MOCK_ISOCHRONE_RESULT);
    await app.inject({ method: "GET", url: `/isochrone?${qs(VALID_PARAMS)}` });
    mockGetIsochroneProvider.mockReturnValueOnce({
      integrationId: "routing-other",
      isochrone: mockIsochrone,
    });
    await app.inject({ method: "GET", url: `/isochrone?${qs(VALID_PARAMS)}` });

    const keys = vi.mocked(hashKey).mock.results.map((entry) => entry.value as string);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toContain("routing-acme");
    expect(keys[1]).toContain("routing-other");
  });

  it("keeps an area made with live traffic no longer than a route", async () => {
    const { withCache } = await import("../../utils/cache.js");
    mockIsochrone.mockResolvedValue(MOCK_ISOCHRONE_RESULT);
    await app.inject({ method: "GET", url: `/isochrone?${qs(VALID_PARAMS)}` });
    const [, kept, , options] = vi.mocked(withCache).mock.calls[0] ?? [];
    expect(options?.ttlFor?.(MOCK_ISOCHRONE_RESULT) ?? kept).toBe(3600);
    expect(options?.ttlFor?.({ ...MOCK_ISOCHRONE_RESULT, liveTraffic: true })).toBe(30);
  });

  it("accepts walking mode", async () => {
    mockIsochrone.mockResolvedValue(MOCK_ISOCHRONE_RESULT);

    const res = await app.inject({
      method: "GET",
      url: `/isochrone?${qs({ ...VALID_PARAMS, mode: "walking" })}`,
    });

    expect(res.statusCode).toBe(200);
    expect(mockIsochrone).toHaveBeenCalledWith(expect.anything(), "walking", expect.anything());
  });

  it("accepts cycling mode", async () => {
    mockIsochrone.mockResolvedValue(MOCK_ISOCHRONE_RESULT);

    const res = await app.inject({
      method: "GET",
      url: `/isochrone?${qs({ ...VALID_PARAMS, mode: "cycling" })}`,
    });

    expect(res.statusCode).toBe(200);
    expect(mockIsochrone).toHaveBeenCalledWith(expect.anything(), "cycling", expect.anything());
  });

  it("returns 400 when required params are missing", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/isochrone?lat=52.52",
    });

    expect(res.statusCode).toBe(400);
  });

  it("filters out non-positive contour values", async () => {
    mockIsochrone.mockResolvedValue(MOCK_ISOCHRONE_RESULT);

    await app.inject({
      method: "GET",
      url: `/isochrone?${qs({ ...VALID_PARAMS, contours: "5,-3,10,0" })}`,
    });

    expect(mockIsochrone).toHaveBeenCalledWith(expect.anything(), expect.anything(), [5, 10]);
  });
});

it("preserves canonical contour receipts in the client-visible response", async () => {
  const contributors = [
    { sourceId: "captured", name: "Captured", attributionText: "before cache" },
  ];
  const payload = {
    origin: [13.37, 52.52],
    mode: "driving",
    contributors,
    attributions: contributors,
    contours: [
      {
        time: 5,
        contributors,
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [13, 52],
              [14, 52],
              [13, 52],
            ],
          ],
        },
      },
    ],
  };
  mockIsochrone.mockResolvedValue(payload);
  const res = await app.inject({ method: "GET", url: `/isochrone?${qs(VALID_PARAMS)}` });
  expect(res.statusCode).toBe(200);
  expect(res.json()).toEqual(payload);
});
