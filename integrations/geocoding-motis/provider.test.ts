import { fetchFixtureHttpClient } from "@openmapx/integration-framework/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@motis-project/motis-client", () => ({
  geocode: vi.fn(),
  reverseGeocode: vi.fn(),
}));

const motisClient = await import("@motis-project/motis-client");
const { createMotisGeocodingService } = await import("./provider.js");

function provider(localUrl?: string) {
  return createMotisGeocodingService(
    fetchFixtureHttpClient((url, init) => fetch(url, init)),
    localUrl,
    "https://cloud.example",
  );
}

const MATCH = {
  type: "STOP",
  id: "de-DELFI_de:05334:1",
  name: "Aachen Bushof",
  lat: 50.776,
  lon: 6.09,
  score: 90,
  modes: ["BUS"],
};

beforeEach(() => {
  vi.mocked(motisClient.geocode).mockResolvedValue({ data: [MATCH] } as never);
  // The local endpoint answers the reachability probe.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(null, { status: 200 })),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("MOTIS geocoder attribution", () => {
  it("credits a self-hosted MOTIS that answered", async () => {
    const motisGeocodingService = provider("http://motis:8080");
    const [result] = await motisGeocodingService.autocomplete("bushof", "de");
    expect(globalThis.fetch).toHaveBeenCalledWith(
      "http://motis:8080/api/v1/health",
      expect.objectContaining({ redirect: "error" }),
    );
    expect(result?.sourceIds).toEqual(["motis"]);
  });

  it("asks Transitous directly when the deployment has no local MOTIS", async () => {
    const motisGeocodingService = provider();
    const [suggestion] = await motisGeocodingService.autocomplete("bushof", "de");
    const [result] = await motisGeocodingService.geocode("bushof", "de");
    expect(suggestion?.sourceIds).toEqual(["transitous"]);
    expect(result?.sourceIds).toEqual(["transitous"]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("credits the actual reverse-geocoding fallback rather than both configured instances", async () => {
    const motisGeocodingService = provider("http://motis:8080");
    vi.mocked(motisClient.reverseGeocode)
      .mockResolvedValueOnce({ data: [] } as never)
      .mockResolvedValueOnce({
        data: [{ ...MATCH, areas: [{ default: true, name: "Aachen" }] }],
      } as never);
    const result = await motisGeocodingService.reverseGeocode(50.776, 6.09, "de");
    expect(result?.sourceIds).toEqual(["transitous"]);
  });

  it("credits Transitous when the local MOTIS is unreachable", async () => {
    const motisGeocodingService = provider("http://motis:8080");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }),
    );
    const [result] = await motisGeocodingService.autocomplete("bushof", "de");
    expect(result?.sourceIds).toEqual(["transitous"]);
  });
});

describe("MOTIS geocoder failures", () => {
  it("rejects when every instance fails, instead of answering that nothing matches", async () => {
    const motisGeocodingService = provider("http://motis:8080");
    vi.mocked(motisClient.geocode).mockRejectedValue(new Error("HTTP 503"));
    vi.mocked(motisClient.reverseGeocode).mockRejectedValue(new Error("HTTP 503"));
    await expect(motisGeocodingService.geocode("bushof", "de")).rejects.toThrow("HTTP 503");
    await expect(motisGeocodingService.autocomplete("bushof", "de")).rejects.toThrow("HTTP 503");
    await expect(motisGeocodingService.reverseGeocode(50.776, 6.09, "de")).rejects.toThrow(
      "HTTP 503",
    );
  });

  it("asks the client to throw on an HTTP error rather than hand back no data", async () => {
    const motisGeocodingService = provider();
    await motisGeocodingService.geocode("bushof", "de");
    await motisGeocodingService.autocomplete("bushof", "de");
    for (const [request] of vi.mocked(motisClient.geocode).mock.calls) {
      expect(request).toMatchObject({ throwOnError: true });
    }
  });

  it("preserves a reverse lookup failure when the fallback has no match", async () => {
    const geocoder = provider("http://motis:8080");
    vi.mocked(motisClient.reverseGeocode)
      .mockRejectedValueOnce(new Error("HTTP 503"))
      .mockResolvedValueOnce({ data: [] } as never);
    await expect(geocoder.reverseGeocode(50.776, 6.09)).rejects.toThrow("HTTP 503");
  });

  it("still answers from Transitous when only the local MOTIS fails", async () => {
    const motisGeocodingService = provider("http://motis:8080");
    vi.mocked(motisClient.geocode)
      .mockRejectedValueOnce(new Error("HTTP 503"))
      .mockResolvedValueOnce({ data: [MATCH] } as never);
    const [result] = await motisGeocodingService.geocode("bushof", "de");
    expect(result?.sourceIds).toEqual(["transitous"]);
  });
});
