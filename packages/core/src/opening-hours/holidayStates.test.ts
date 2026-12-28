import { describe, expect, it } from "vitest";
import { holidayStateAt } from "./holidayStates";

describe("holidayStateAt", () => {
  it.each([
    ["Potsdam, in the state around Berlin", "de", 13.06, 52.4, "DE-BB"],
    ["Berlin", "de", 13.4, 52.52, "DE-BE"],
    ["Bremerhaven, apart from Bremen", "de", 8.58, 53.55, "DE-HB"],
    ["Heligoland, off the coast", "de", 7.89, 54.18, "DE-SH"],
    ["Manhattan, off the simplified coast", "us", -73.98, 40.75, "US-NY"],
    ["Gerona, a province of Catalonia", "es", 2.82, 41.98, "ES-CT"],
    ["Paris, in no state with holidays of its own", "fr", 2.35, 48.85, undefined],
    ["a point far from the country", "de", -73.98, 40.75, undefined],
    ["a country without such states", "at", 16.37, 48.21, undefined],
  ])("knows the state of %s", (_, country, lon, lat, state) => {
    expect(holidayStateAt(country, lon, lat)).toBe(state);
  });
});
