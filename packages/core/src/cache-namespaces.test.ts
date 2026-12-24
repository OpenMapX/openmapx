import { describe, expect, it } from "vitest";
import { aggregateCacheNamespaces, resolveCachePattern } from "./cache-namespaces";

describe("resolveCachePattern", () => {
  it.each([
    ["geocoding", "int:geocoding:*"],
    ["int:geocoding", "int:geocoding:*"],
    ["cache:winter-sports", "cache:winter-sports:*"],
    ["all", "int:all:*"],
    ["", "int::*"],
    ["int:geocoding:*", "int:geocoding:*"],
    ["cache:geocode*", "cache:geocode*"],
  ])("resolves %j to %j", (target, expected) => {
    expect(resolveCachePattern(target)).toBe(expected);
  });
});

describe("aggregateCacheNamespaces", () => {
  it("groups by whose data it is and sorts by count then name", () => {
    expect(
      aggregateCacheNamespaces([
        "int:transit:journeys:a",
        "int:geocoding:forward:a",
        "int:transit:journeys:b",
        "int:geocoding:reverse:a",
        // Revisions and queries put separators anywhere in a key.
        'int:weather:c85e0e61:current:52.50,13.40:metric:["dwd"]',
        "cache:winter-sports:features-v2:47,11,47.1,11.1c85e0e61:",
        "cache:winter-sports:features-v2:52.5,13.4,52.6,13.5c85e0e61:",
        "int:geocoding:forward:b",
        "standalone",
        "int::value",
      ]),
    ).toEqual([
      { namespace: "int:geocoding", count: 3 },
      { namespace: "cache:winter-sports", count: 2 },
      { namespace: "int:transit", count: 2 },
      { namespace: "int:", count: 1 },
      { namespace: "int:weather", count: 1 },
      { namespace: "standalone", count: 1 },
    ]);
  });

  it("returns an empty list for an empty key set", () => {
    expect(aggregateCacheNamespaces([])).toEqual([]);
  });
});
