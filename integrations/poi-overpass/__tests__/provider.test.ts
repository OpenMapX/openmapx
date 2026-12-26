import { describe, expect, it, vi } from "vitest";

vi.mock("@openmapx/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openmapx/core")>();
  return {
    ...actual,
    searchByFilter: vi.fn().mockResolvedValue({ results: [] }),
  };
});

describe("overpassProvider", () => {
  it("declares itself the fusion base, so OSM stays authoritative in any provider order", async () => {
    const { overpassProvider } = await import("../index");
    expect(overpassProvider.fusionRole).toBe("base");
  });

  it("forwards the filter and acquisition signal to core searchByFilter", async () => {
    const place = { id: "n1", name: "Café Test", coordinates: [13.4, 52.5] as [number, number] };
    const coreMod = await import("@openmapx/core");
    vi.mocked(coreMod.searchByFilter).mockResolvedValue({ results: [place], truncated: true });

    const { overpassProvider } = await import("../index");
    const filter = {
      selectors: [{ tags: [{ key: "amenity", value: "cafe" }] }],
    };
    const bbox = { west: 13.0, south: 52.0, east: 14.0, north: 53.0 };

    const { signal } = new AbortController();
    const result = await overpassProvider.searchByFilter?.(filter as never, bbox, { signal });
    expect(coreMod.searchByFilter).toHaveBeenCalledWith(filter, bbox, signal, undefined);
    expect(vi.mocked(coreMod.searchByFilter).mock.lastCall?.[2]).toBe(signal);
    expect(result).toEqual({ results: [place], truncated: true });
  });

  it.each([
    ["New York", [-73.99, 40.76], { road: "Broadway", house_number: "1515" }, "1515 Broadway"],
    ["Berlin", [13.4, 52.5], { road: "Hauptstraße", house_number: "5" }, "Hauptstraße 5"],
    ["a hamlet", [15.5, 49.9], { place: "Nová Ves", house_number: "12" }, "Nová Ves 12"],
    [
      "a place that names its country, across the border",
      [7.8, 48.573],
      { road: "Rue du Port", house_number: "3", country_code: "fr" },
      "3 Rue du Port",
    ],
    ["a street without a number", [2.35, 48.86], { road: "Rue de Rivoli" }, "Rue de Rivoli"],
    ["a hamlet without a number", [17.1, 49.3], { place: "Nová Ves" }, undefined],
    ["a number only", [17.1, 49.3], { house_number: "12" }, undefined],
    ["a town only", [2.35, 48.86], { city: "Paris" }, undefined],
  ] as const)(
    "writes the address of %s in the order of its country",
    async (_, at, parts, line) => {
      const coreMod = await import("@openmapx/core");
      vi.mocked(coreMod.searchByFilter).mockResolvedValue({
        results: [{ id: "n1", name: "Café", coordinates: [...at], addressComponents: parts }],
      });
      const { overpassProvider } = await import("../index");
      const bbox = { west: 0, south: 0, east: 1, north: 1 };
      const outcome = await overpassProvider.searchByFilter?.({ selectors: [] }, bbox);
      expect(outcome).toEqual({
        results: [{ id: "n1", name: "Café", coordinates: [...at], address: line }],
      });
    },
  );
});
