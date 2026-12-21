import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callArg } from "../../test/mock-calls";

vi.mock("../../integration-host.js", () => ({ getIntegration: () => ({ enabled: true }) }));
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  encodePolyline: vi.fn(() => "encoded_string"),
}));

let mockFetch: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.stubEnv("VALHALLA_URL", "https://height.example/engine/");
  vi.stubEnv("VALHALLA_API_KEY", "");
  mockFetch = vi.fn();
  vi.stubGlobal("fetch", mockFetch);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mockOk(data: unknown) {
  return { ok: true, json: async () => data } as Response;
}

function mockNotOk(status = 500) {
  return { ok: false, status } as Response;
}

function makeCoords(count: number): [number, number][] {
  const coords: [number, number][] = [];
  for (let i = 0; i < count; i++) {
    coords.push([13.388 + i * 0.001, 52.517 + i * 0.001]);
  }
  return coords;
}

function makeHeightResponse(pairs: [number, number][]) {
  return { range_height: pairs };
}

const sampleCoords: [number, number][] = [
  [13.388, 52.517],
  [13.392, 52.521],
  [13.397, 52.529],
];

const sampleRangeHeight: [number, number][] = [
  [0, 34.5],
  [50, 36.2],
  [100, 38.1],
  [150, 37.0],
];

describe("elevationService", () => {
  describe("getElevation()", () => {
    it.each([
      ["", ""],
      ["  ", "leftover-key"],
      ["https://api.stadiamaps.com", " "],
      ["http://api.stadiamaps.com", "synthetic"],
      ["http://engine.example", "synthetic"],
    ])("keeps coordinates local without a usable height endpoint (%s)", async (url, key) => {
      vi.stubEnv("VALHALLA_URL", url);
      vi.stubEnv("VALHALLA_API_KEY", key);
      const { elevationService } = await import("../elevation.service.js");
      expect(await elevationService.getElevation(sampleCoords)).toBeNull();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("does not fall back to a remote server when managed elevation is disabled", async () => {
      const registry = await import("../service-registry.js");
      vi.spyOn(registry, "serviceUrl").mockReturnValue("http://openmapx-valhalla:8002");
      vi.stubEnv("SERVICE_VALHALLA_BUILD_ELEVATION", "False");
      const { elevationService } = await import("../elevation.service.js");
      expect(await elevationService.getElevation(sampleCoords)).toBeNull();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("does not forward a hosted key to the managed height service", async () => {
      const registry = await import("../service-registry.js");
      vi.spyOn(registry, "serviceUrl").mockReturnValue("http://openmapx-valhalla:8002");
      vi.stubEnv("VALHALLA_API_KEY", "leftover-key");
      mockFetch.mockResolvedValueOnce(mockOk(makeHeightResponse(sampleRangeHeight)));
      const { elevationService } = await import("../elevation.service.js");
      await elevationService.getElevation(sampleCoords);
      expect(callArg(mockFetch, 0, 0)).toBe("http://openmapx-valhalla:8002/height");
    });

    it("maps each range_height pair to {distance, elevation}", async () => {
      mockFetch.mockResolvedValueOnce(mockOk(makeHeightResponse(sampleRangeHeight)));

      const { elevationService } = await import("../elevation.service.js");
      const result = await elevationService.getElevation(sampleCoords, 5000);

      expect(result?.points).toHaveLength(4);
      expect(result?.interval).toBe(50);
      expect(result?.points).toEqual([
        { distance: 0, elevation: 34.5 },
        { distance: 50, elevation: 36.2 },
        { distance: 100, elevation: 38.1 },
        { distance: 150, elevation: 37.0 },
      ]);
    });

    it("simplifies to max 500 points when input exceeds 500", async () => {
      const largeCoords = makeCoords(600);
      mockFetch.mockResolvedValueOnce(mockOk(makeHeightResponse(sampleRangeHeight)));

      const { encodePolyline } = await import("@openmapx/core");
      const encodeMock = encodePolyline as ReturnType<typeof vi.fn>;
      const callsBefore = encodeMock.mock.calls.length;

      const { elevationService } = await import("../elevation.service.js");
      await elevationService.getElevation(largeCoords, 10000);

      // encodePolyline should have been called with at most 500 points
      const callArgs = encodeMock.mock.calls[callsBefore]?.[0] as [number, number][];
      expect(callArgs).toHaveLength(500);
    });

    it("passes through coordinates unchanged when ≤500 points", async () => {
      mockFetch.mockResolvedValueOnce(mockOk(makeHeightResponse(sampleRangeHeight)));

      const { encodePolyline } = await import("@openmapx/core");
      const encodeMock = encodePolyline as ReturnType<typeof vi.fn>;
      const callsBefore = encodeMock.mock.calls.length;

      const { elevationService } = await import("../elevation.service.js");
      await elevationService.getElevation(sampleCoords, 5000);

      const callArgs = encodeMock.mock.calls[callsBefore]?.[0] as [number, number][];
      expect(callArgs).toEqual(sampleCoords);
    });

    it.each([
      [50_000, 50],
      [200_000, 100],
      [600_000, 200],
      [0, 50],
      [undefined, 50],
    ])("uses resample interval %s -> %s metres", async (distance, interval) => {
      mockFetch.mockResolvedValueOnce(mockOk(makeHeightResponse(sampleRangeHeight)));
      const { elevationService } = await import("../elevation.service.js");
      const result = await elevationService.getElevation(sampleCoords, distance);
      expect(result?.interval).toBe(interval);
    });

    it("returns null on HTTP error", async () => {
      mockFetch.mockResolvedValueOnce(mockNotOk(500));

      const { elevationService } = await import("../elevation.service.js");
      const result = await elevationService.getElevation(sampleCoords, 5000);

      expect(result).toBeNull();
    });

    it("returns null when range_height is empty", async () => {
      mockFetch.mockResolvedValueOnce(mockOk(makeHeightResponse([])));

      const { elevationService } = await import("../elevation.service.js");
      const result = await elevationService.getElevation(sampleCoords, 5000);

      expect(result).toBeNull();
    });

    it("returns null when range_height is missing", async () => {
      mockFetch.mockResolvedValueOnce(mockOk({}));

      const { elevationService } = await import("../elevation.service.js");
      const result = await elevationService.getElevation(sampleCoords, 5000);

      expect(result).toBeNull();
    });

    it("returns null when fetch throws", async () => {
      mockFetch.mockRejectedValueOnce(new Error("network failure"));

      const { elevationService } = await import("../elevation.service.js");
      const result = await elevationService.getElevation(sampleCoords, 5000);

      expect(result).toBeNull();
    });

    it("sends POST to VALHALLA_URL/height with correct body", async () => {
      mockFetch.mockResolvedValueOnce(mockOk(makeHeightResponse(sampleRangeHeight)));

      const { elevationService } = await import("../elevation.service.js");
      await elevationService.getElevation(sampleCoords, 5000);

      const url = callArg(mockFetch, 0, 0) as string;
      expect(url).toBe("https://height.example/engine/height");

      const options = callArg(mockFetch, 0, 1) as RequestInit;
      expect(options.method).toBe("POST");
      expect(options.redirect).toBe("error");

      const body = JSON.parse(options.body as string);
      expect(body.encoded_polyline).toBe("encoded_string");
      expect(body.range).toBe(true);
      expect(body.resample_distance).toBe(50);
      expect(body.height_precision).toBe(1);
      expect(body.shape_format).toBe("polyline6");
    });

    it("passes precision 6 to encodePolyline", async () => {
      mockFetch.mockResolvedValueOnce(mockOk(makeHeightResponse(sampleRangeHeight)));

      const { encodePolyline } = await import("@openmapx/core");
      const { elevationService } = await import("../elevation.service.js");
      await elevationService.getElevation(sampleCoords, 5000);

      expect(encodePolyline).toHaveBeenCalledWith(sampleCoords, 6);
    });
  });
});

it.each([
  ["https://api.stadiamaps.com", ["stadia-maps"]],
  ["https://api-eu.stadiamaps.com.", ["stadia-maps"]],
  ["https://valhalla.internal:8002", []],
] as const)(
  "captures only the known height acquisition supplier for %s",
  async (baseUrl, expected) => {
    vi.stubEnv("VALHALLA_URL", baseUrl);
    vi.stubEnv("VALHALLA_API_KEY", "explicit/key");
    let resolve!: (value: Response) => void;
    mockFetch.mockImplementation(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const { elevationService } = await import("../elevation.service.js");
    const pending = elevationService.getElevation(sampleCoords);
    expect(callArg(mockFetch, 0, 0)).toBe(`${baseUrl}/height?api_key=explicit%2Fkey`);
    vi.stubEnv("VALHALLA_URL", "https://api-eu.stadiamaps.com");
    resolve(mockOk(makeHeightResponse(sampleRangeHeight)));
    const result = await pending;
    expect(result?.contributors?.map((item) => item.sourceId)).toEqual(expected);
    expect(result?.contributorCoverage).toBe("partial");
    expect(
      result?.contributors?.some(
        (item) =>
          item.sourceId === "openstreetmap" ||
          item.licensing?.bindings.some(
            (b) => b.license.kind === "spdx" && b.license.expression === "MIT",
          ),
      ),
    ).toBe(false);
  },
);
