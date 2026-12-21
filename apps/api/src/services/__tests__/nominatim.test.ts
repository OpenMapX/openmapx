import { fetchFixtureHttpClient } from "@openmapx/integration-framework/testing";
import { describe, expect, it, vi } from "vitest";
import { geocodingAdapterContract } from "./support/geocoding-adapter-contract.js";

const { mockFetch, mockOk, mockNotOk } = geocodingAdapterContract("Nominatim");

function makeBerlinResult(overrides: Record<string, unknown> = {}) {
  return {
    place_id: 42,
    osm_type: "node",
    osm_id: 123456,
    lat: "52.5200",
    lon: "13.3700",
    display_name: "Berlin, Germany",
    category: "place",
    type: "city",
    importance: 0.87,
    ...overrides,
  };
}

async function loadModule() {
  vi.resetModules();
  const { createNominatimService } = await import("@integrations/geocoding-nominatim/provider.js");
  return {
    nominatimService: createNominatimService(
      fetchFixtureHttpClient((url, init) => fetch(url, init)),
      "https://nominatim.test",
    ),
  };
}

// geocode

describe("geocode", () => {
  it("parses lat/lon from strings and maps all fields", async () => {
    const result = makeBerlinResult();
    mockFetch.mockResolvedValueOnce(mockOk([result]));
    const { nominatimService } = await loadModule();

    const results = await nominatimService.geocode("Berlin");

    expect(results).toHaveLength(1);
    expect(results[0]?.id).toBe("osm:node/123456");
    expect(results[0]?.label).toBe("Berlin, Germany");
    expect(results[0]?.coordinates).toEqual([13.37, 52.52]);
    expect(results[0]?.confidence).toBe(0.87);
    expect(results[0]?.rawCategory).toBe("place/city");
  });

  it("makes ID from osm_type/osm_id", async () => {
    const result = makeBerlinResult({ osm_type: "way", osm_id: 999 });
    mockFetch.mockResolvedValueOnce(mockOk([result]));
    const { nominatimService } = await loadModule();

    const results = await nominatimService.geocode("Berlin");
    expect(results[0]?.id).toBe("osm:way/999");
  });

  it('maps class "highway" to "street"', async () => {
    const result = makeBerlinResult({ category: "highway", type: "residential" });
    mockFetch.mockResolvedValueOnce(mockOk([result]));
    const { nominatimService } = await loadModule();

    const results = await nominatimService.geocode("Berlin");
    expect(results[0]?.type).toBe("street");
  });

  it('maps class "place" + type "house" to "address"', async () => {
    const result = makeBerlinResult({ category: "place", type: "house" });
    mockFetch.mockResolvedValueOnce(mockOk([result]));
    const { nominatimService } = await loadModule();

    const results = await nominatimService.geocode("Berlin");
    expect(results[0]?.type).toBe("address");
  });

  it('maps class "amenity" to "poi"', async () => {
    const result = makeBerlinResult({ category: "amenity", type: "cafe" });
    mockFetch.mockResolvedValueOnce(mockOk([result]));
    const { nominatimService } = await loadModule();

    const results = await nominatimService.geocode("Berlin");
    expect(results[0]?.type).toBe("poi");
  });

  it('maps class "shop" to "poi"', async () => {
    const result = makeBerlinResult({ category: "shop", type: "supermarket" });
    mockFetch.mockResolvedValueOnce(mockOk([result]));
    const { nominatimService } = await loadModule();

    const results = await nominatimService.geocode("Berlin");
    expect(results[0]?.type).toBe("poi");
  });

  it('maps class "tourism" to "poi"', async () => {
    const result = makeBerlinResult({ category: "tourism", type: "museum" });
    mockFetch.mockResolvedValueOnce(mockOk([result]));
    const { nominatimService } = await loadModule();

    const results = await nominatimService.geocode("Berlin");
    expect(results[0]?.type).toBe("poi");
  });

  it('maps class "leisure" to "poi"', async () => {
    const result = makeBerlinResult({ category: "leisure", type: "park" });
    mockFetch.mockResolvedValueOnce(mockOk([result]));
    const { nominatimService } = await loadModule();

    const results = await nominatimService.geocode("Berlin");
    expect(results[0]?.type).toBe("poi");
  });

  it('maps unknown class to "region"', async () => {
    const result = makeBerlinResult({ category: "boundary", type: "administrative" });
    mockFetch.mockResolvedValueOnce(mockOk([result]));
    const { nominatimService } = await loadModule();

    const results = await nominatimService.geocode("Berlin");
    expect(results[0]?.type).toBe("region");
  });

  it("sends User-Agent and Accept-Language headers", async () => {
    mockFetch.mockResolvedValueOnce(mockOk([]));
    const { nominatimService } = await loadModule();

    await nominatimService.geocode("Berlin", "de");

    const [, options] = mockFetch.mock.calls[0] ?? [];
    expect(options.headers["User-Agent"]).toBe("Open-MapX/1.0");
    expect(options.headers["Accept-Language"]).toBe("de");
  });

  it("defaults Accept-Language to en when no lang provided", async () => {
    mockFetch.mockResolvedValueOnce(mockOk([]));
    const { nominatimService } = await loadModule();

    await nominatimService.geocode("Berlin");

    const [, options] = mockFetch.mock.calls[0] ?? [];
    expect(options.headers["Accept-Language"]).toBe("en");
  });

  it("throws on HTTP error", async () => {
    mockFetch.mockResolvedValueOnce(mockNotOk(503));
    const { nominatimService } = await loadModule();

    await expect(nominatimService.geocode("Berlin")).rejects.toThrow("HTTP 503");
  });
});

// reverseGeocode

describe("reverseGeocode", () => {
  it("builds a country-aware address from components", async () => {
    // Address formatting is delegated to @fragaria/address-formatter, which
    // applies local conventions — German addresses place the house number
    // AFTER the street name and combine postcode with city.
    const reverseResult = {
      display_name: "Alexanderplatz, Berlin, 10178, Germany",
      address: {
        house_number: "1",
        road: "Alexanderplatz",
        city: "Berlin",
        postcode: "10178",
        country: "Germany",
        country_code: "de",
      },
    };
    mockFetch.mockResolvedValueOnce(mockOk(reverseResult));
    const { nominatimService } = await loadModule();

    const result = await nominatimService.reverseGeocode(52.52, 13.41);

    expect(result).not.toBeNull();
    expect(result?.address).toBe("Alexanderplatz 1, 10178 Berlin, Germany");
    expect(result?.city).toBe("Berlin");
  });

  it("falls back city from city to town to village", async () => {
    const reverseResult = {
      display_name: "Some Village, Germany",
      address: {
        village: "Dorfstadt",
        country: "Germany",
      },
    };
    mockFetch.mockResolvedValueOnce(mockOk(reverseResult));
    const { nominatimService } = await loadModule();

    const result = await nominatimService.reverseGeocode(52.0, 13.0);

    expect(result?.city).toContain("Dorfstadt");
  });

  it("excludes POI/landmark names and region codes from the address line", async () => {
    // The panel renders `place.name` separately, so repeating it inside the
    // address string is noise. Nominatim's ISO3166-2-lvl* region codes are
    // likewise dropped — the formatter only sees the whitelisted fields.
    const reverseResult = {
      display_name: "Brandenburg Gate, Pariser Platz, Berlin, Germany",
      address: {
        tourism: "Brandenburg Gate",
        "ISO3166-2-lvl4": "DE-BE",
        city: "Berlin",
        country: "Germany",
        country_code: "de",
      },
    };
    mockFetch.mockResolvedValueOnce(mockOk(reverseResult));
    const { nominatimService } = await loadModule();

    const result = await nominatimService.reverseGeocode(52.52, 13.37);

    expect(result?.address).not.toContain("Brandenburg Gate");
    expect(result?.address).not.toContain("DE-BE");
    expect(result?.address).toContain("Berlin");
    expect(result?.address).toContain("Germany");
  });

  it("includes state or county in city field", async () => {
    const reverseResult = {
      display_name: "Somewhere, Berlin, Germany",
      address: {
        city: "Berlin",
        state: "Berlin",
        country: "Germany",
      },
    };
    mockFetch.mockResolvedValueOnce(mockOk(reverseResult));
    const { nominatimService } = await loadModule();

    const result = await nominatimService.reverseGeocode(52.52, 13.37);

    expect(result?.city).toBe("Berlin, Berlin");
  });

  it("preserves HTTP failures and deadlines for the geocoding circuit breaker", async () => {
    const { nominatimService } = await loadModule();
    mockFetch.mockResolvedValueOnce(mockNotOk(503));
    await expect(nominatimService.reverseGeocode(52.52, 13.37)).rejects.toMatchObject({
      status: 503,
    });

    mockFetch.mockRejectedValueOnce(new DOMException("deadline", "TimeoutError"));
    await expect(nominatimService.reverseGeocode(52.52, 13.37)).rejects.toMatchObject({
      name: "TimeoutError",
    });
  });

  it("returns null when response contains error field", async () => {
    const reverseResult = { display_name: "", error: "Unable to geocode" };
    mockFetch.mockResolvedValueOnce(mockOk(reverseResult));
    const { nominatimService } = await loadModule();

    const result = await nominatimService.reverseGeocode(52.52, 13.37);
    expect(result).toBeNull();
  });
});

// autocomplete

describe("autocomplete", () => {
  it("sets label to the first comma-separated part of display_name", async () => {
    const result = makeBerlinResult({ display_name: "Berlin, Germany" });
    mockFetch.mockResolvedValueOnce(mockOk([result]));
    const { nominatimService } = await loadModule();

    const results = await nominatimService.autocomplete("Ber");

    expect(results).toHaveLength(1);
    expect(results[0]?.label).toBe("Berlin");
    expect(results[0]?.sublabel).toBe("Berlin, Germany");
  });

  it("maps all fields correctly for autocomplete", async () => {
    const result = makeBerlinResult({ category: "amenity", type: "restaurant" });
    mockFetch.mockResolvedValueOnce(mockOk([result]));
    const { nominatimService } = await loadModule();

    const results = await nominatimService.autocomplete("restaurant");

    expect(results[0]?.id).toBe("osm:node/123456");
    expect(results[0]?.coordinates).toEqual([13.37, 52.52]);
    expect(results[0]?.type).toBe("poi");
    expect(results[0]?.rawCategory).toBe("amenity/restaurant");
    expect(typeof results[0]?.iconPath).toBe("string");
  });
});
