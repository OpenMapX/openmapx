import { describe, expect, it } from "vitest";
import type { MatchResult } from "../types/routing";
import {
  appendCountrySpans,
  countriesBetweenMeters,
  countryAtMeters,
  matchCountriesByPoint,
} from "./routeCountries";

describe("route countries", () => {
  it("reads each matched point's country from its edge", () => {
    const match: MatchResult = {
      geometry: [],
      mode: "driving",
      edges: [
        { length: 1, beginShapeIndex: 0, endShapeIndex: 1, endNodeCountryCode: "NL" },
        { length: 1, beginShapeIndex: 1, endShapeIndex: 2 },
      ],
      points: [
        { lat: 0, lng: 0, type: "matched", edgeIndex: 0 },
        { lat: 0, lng: 0, type: "matched", edgeIndex: 1 },
        { lat: 0, lng: 0, type: "unmatched" },
      ],
    };
    expect(matchCountriesByPoint(match)).toEqual(["NL", null, null]);
  });

  it("opens a span only where the country changes, across windows", () => {
    const cum = [0, 100, 200, 300, 400, 500];
    const first = appendCountrySpans([], cum, 0, ["NL", "NL", "NL"]);
    // Windows share a point.
    const both = appendCountrySpans(first, cum, 2, ["NL", "NL", "DE", "DE"]);
    expect(both).toEqual([
      { fromMeters: 0, toMeters: 300, countryCode: "NL" },
      { fromMeters: 400, toMeters: 500, countryCode: "DE" },
    ]);
    expect(first).toEqual([{ fromMeters: 0, toMeters: 200, countryCode: "NL" }]);
  });

  it("leaves a gap where a point or a window has no country", () => {
    const cum = [0, 100, 200, 300, 400, 500];
    const first = appendCountrySpans([], cum, 0, ["NL", null, "NL", null]);
    expect(appendCountrySpans(first, cum, 5, ["NL"])).toEqual([
      { fromMeters: 0, toMeters: 0, countryCode: "NL" },
      { fromMeters: 200, toMeters: 200, countryCode: "NL" },
      { fromMeters: 500, toMeters: 500, countryCode: "NL" },
    ]);
  });

  it("answers the country at a distance along the route", () => {
    const spans = [
      { fromMeters: 50, toMeters: 300, countryCode: "NL" },
      { fromMeters: 400, toMeters: 900, countryCode: "DE" },
    ];
    expect(countryAtMeters(spans, 10)).toBeUndefined();
    expect(countryAtMeters(spans, 50)).toBe("NL");
    expect(countryAtMeters(spans, 399)).toBe("NL");
    expect(countryAtMeters(spans, 1200)).toBe("DE");
  });

  it("answers every country between two distances", () => {
    const spans = [
      { fromMeters: 500, toMeters: 3_900, countryCode: "NL" },
      { fromMeters: 4_000, toMeters: 9_000, countryCode: "DE" },
    ];
    expect(countriesBetweenMeters(spans, 1_500, 3_500)).toEqual(["NL"]);
    expect(countriesBetweenMeters(spans, 2_200, 4_200)).toEqual(["NL", "DE"]);
    expect(countriesBetweenMeters(spans, 3_900, 5_900)).toEqual(["NL", "DE"]);
    expect(countriesBetweenMeters(spans, 3_950, 5_950)).toEqual(["DE"]);
    expect(countriesBetweenMeters(spans, -1_000, 100)).toEqual([]);
  });
});
