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
  areas: [],
};

beforeEach(() => {
  vi.mocked(motisClient.geocode).mockResolvedValue({ data: [MATCH] } as never);
  // No synthetic reachability probe should precede a query.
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
    expect(globalThis.fetch).not.toHaveBeenCalled();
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

  it("keeps an empty reverse result local", async () => {
    vi.mocked(motisClient.reverseGeocode).mockResolvedValueOnce({ data: [] } as never);
    expect(await provider("http://motis:8080").reverseGeocode(50.776, 6.09)).toBeNull();
    expect(motisClient.reverseGeocode).toHaveBeenCalledOnce();
  });
});

describe("MOTIS geocoder labels", () => {
  const areas = [
    { name: "Aachen", adminLevel: 6, matched: false, default: true },
    { name: "North Rhine-Westphalia", adminLevel: 4, matched: false },
    { name: "Germany", adminLevel: 2, matched: false },
  ];

  it("says in which town an address is, in the order of its country", async () => {
    vi.mocked(motisClient.geocode).mockResolvedValue({
      data: [
        {
          ...MATCH,
          type: "ADDRESS",
          name: "Hauptstraße 5",
          street: "Hauptstraße",
          houseNumber: "5",
          zip: "52066",
          country: "DE",
          areas,
        },
        {
          ...MATCH,
          type: "ADDRESS",
          name: "Main Street 5",
          street: "Main Street",
          houseNumber: "5",
          country: "US",
          areas: [
            { name: "Springfield", adminLevel: 8, matched: false, default: true },
            { name: "Illinois", adminLevel: 4, matched: false },
            { name: "United States", adminLevel: 2, matched: false },
          ],
        },
      ],
    } as never);
    const [aachen, springfield] = await provider().autocomplete("hauptstr 5", "en");
    expect(aachen).toMatchObject({
      label: "Hauptstraße 5",
      sublabel: "Hauptstraße 5, 52066 Aachen, Germany",
    });
    expect(springfield).toMatchObject({
      label: "5 Main Street",
      sublabel: "5 Main Street, Springfield, Illinois, United States",
    });
    const [result] = await provider().geocode("hauptstr 5", "en");
    expect(result).toMatchObject({
      name: "Hauptstraße 5",
      label: "Hauptstraße 5, 52066 Aachen, Germany",
    });
  });

  it("keeps the postcode of an address whose town is unknown", async () => {
    vi.mocked(motisClient.geocode).mockResolvedValue({
      data: [
        {
          ...MATCH,
          type: "ADDRESS",
          name: "Hauptstraße 5,  - ",
          street: "Hauptstraße",
          houseNumber: "5",
          zip: "52066",
          country: "DE",
        },
      ],
    } as never);
    const [address] = await provider().autocomplete("hauptstr 5", "en");
    expect(address).toMatchObject({ label: "Hauptstraße 5", sublabel: "Hauptstraße 5, 52066" });
  });

  it("tells stops of the same name apart by their town", async () => {
    vi.mocked(motisClient.geocode).mockResolvedValue({
      data: [{ ...MATCH, name: "Bahnhof", country: "DE", areas }],
    } as never);
    const [stop] = await provider().autocomplete("bahnhof", "en");
    expect(stop).toMatchObject({
      label: "Bahnhof",
      sublabel: "Bahnhof, Aachen, North Rhine-Westphalia, Germany",
    });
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

  it("never sends a second query to Transitous after local failures", async () => {
    const service = provider("http://motis:8080");
    vi.mocked(motisClient.geocode).mockRejectedValueOnce(new Error("HTTP 503"));
    vi.mocked(motisClient.reverseGeocode).mockRejectedValueOnce(new Error("HTTP 503"));
    await expect(service.geocode("Aachen")).rejects.toThrow("HTTP 503");
    await expect(service.reverseGeocode(50.776, 6.09)).rejects.toThrow("HTTP 503");
    expect(motisClient.geocode).toHaveBeenCalledOnce();
    expect(motisClient.reverseGeocode).toHaveBeenCalledOnce();
  });
});
