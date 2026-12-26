import { describe, expect, it } from "vitest";
import type { MatchResult } from "../types/routing";
import {
  appendCountrySpans,
  countriesBetweenMeters,
  countryAtMeters,
  countryCodeOf,
  matchCountriesByPoint,
} from "./routeCountries";

describe("route countries", () => {
  it("takes a code that stands for no country as unknown", () => {
    for (const code of ["ZZ", "xx", "AA", "QM", "", "none", "GERMANY", 1, null])
      expect(countryCodeOf(code)).toBeNull();
    for (const code of ["NL", "de", "QA", "XK"]) expect(countryCodeOf(code)).toBe(code);
  });

  it("reads each matched point's country from its edge", () => {
    const match: MatchResult = {
      geometry: [],
      mode: "driving",
      edges: [
        { length: 1, beginShapeIndex: 0, endShapeIndex: 1, endNodeCountryCode: "NL" },
        { length: 1, beginShapeIndex: 1, endShapeIndex: 2 },
        { length: 1, beginShapeIndex: 2, endShapeIndex: 3, endNodeCountryCode: "none" },
      ],
      points: [
        { lat: 0, lng: 0, type: "matched", edgeIndex: 0 },
        { lat: 0, lng: 0, type: "matched", edgeIndex: 1 },
        { lat: 0, lng: 0, type: "matched", edgeIndex: 2 },
        { lat: 0, lng: 0, type: "unmatched" },
      ],
    };
    expect(matchCountriesByPoint(match)).toEqual(["NL", null, null, null]);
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

  it("records where a point or a window has no country", () => {
    const cum = [0, 100, 200, 300, 400, 500];
    const first = appendCountrySpans([], cum, 0, ["NL", null, "NL", null]);
    expect(appendCountrySpans(first, cum, 3, [null, null, "NL"])).toEqual([
      { fromMeters: 0, toMeters: 0, countryCode: "NL" },
      { fromMeters: 100, toMeters: 100, countryCode: null },
      { fromMeters: 200, toMeters: 200, countryCode: "NL" },
      { fromMeters: 300, toMeters: 400, countryCode: null },
      { fromMeters: 500, toMeters: 500, countryCode: "NL" },
    ]);
  });

  it("replaces a window that is fetched again", () => {
    const cum = [0, 100, 200, 300, 400];
    const first = appendCountrySpans([], cum, 0, ["NL", "NL", "NL"]);
    const both = appendCountrySpans(first, cum, 2, ["DE", "DE", "DE"]);
    expect(both).toEqual([
      { fromMeters: 0, toMeters: 200, countryCode: "NL" },
      { fromMeters: 200, toMeters: 400, countryCode: "DE" },
    ]);
    expect(appendCountrySpans(both, cum, 0, ["NL", "BE", "NL"])).toEqual([
      { fromMeters: 0, toMeters: 0, countryCode: "NL" },
      { fromMeters: 100, toMeters: 100, countryCode: "BE" },
      { fromMeters: 200, toMeters: 200, countryCode: "NL" },
      { fromMeters: 200, toMeters: 400, countryCode: "DE" },
    ]);
  });

  it("keeps the countries of a window after the one that is fetched again", () => {
    const cum = [0, 100, 200, 300, 400];
    const first = appendCountrySpans([], cum, 0, ["NL", "NL", "NL"]);
    const both = appendCountrySpans(first, cum, 2, ["NL", "DE", "DE"]);
    const refreshed = appendCountrySpans(both, cum, 0, ["NL", "NL", "NL"]);
    expect(refreshed).toEqual(both);
    expect(appendCountrySpans(refreshed, cum, 2, [null, null, null])).toEqual(both);
  });

  it("keeps a known country where a window that is fetched again has none", () => {
    const cum = [0, 100, 200, 300, 400];
    const first = appendCountrySpans([], cum, 0, ["NL", "NL", "DE", null, "NL"]);
    expect(appendCountrySpans(first, cum, 0, ["NL", null, null, null, "NL"])).toEqual(first);
    expect(appendCountrySpans(first, cum, 0, ["NL", "NL", "NL", "NL", null])).toEqual([
      { fromMeters: 0, toMeters: 400, countryCode: "NL" },
    ]);
  });

  it("answers the country at a distance along the route", () => {
    const spans = [
      { fromMeters: 50, toMeters: 300, countryCode: "NL" },
      { fromMeters: 400, toMeters: 900, countryCode: "DE" },
      { fromMeters: 1000, toMeters: 1100, countryCode: null },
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
    expect(countriesBetweenMeters(spans, 3_940, 3_960)).toEqual(["NL", "DE"]);
    expect(countriesBetweenMeters(spans, 4_000, 5_950)).toEqual(["NL", "DE"]);
    expect(countriesBetweenMeters(spans, 4_100, 5_950)).toEqual(["DE"]);
    expect(countriesBetweenMeters(spans, -1_000, 100)).toEqual([]);
  });
});
