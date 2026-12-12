import { directionsQueryKey } from "@openmapx/core";
import { describe, expect, it } from "vitest";
import { isRecentMapDataQueryKey } from "./recentMapDataCache";

describe("isRecentMapDataQueryKey", () => {
  for (const root of ["place", "weather", "isochrone", "sun-times", "geocode"]) {
    it(`keeps the existing ${root} map-data root persistable`, () => {
      expect(isRecentMapDataQueryKey([root, "fixture"])).toBe(true);
    });
  }

  it("rejects personal timeline days from persisted query storage", () => {
    expect(isRecentMapDataQueryKey(["personalTimeline", "day", "2026-08-09"])).toBe(false);
  });
});

it("only remembers non-live directions without closure avoidance", () => {
  for (const mode of ["driving", "motorcycle", "cycling", "walking"] as const) {
    for (const avoidClosures of [true, false]) {
      const key = directionsQueryKey({
        waypoints: [
          [1, 2],
          [3, 4],
        ],
        mode,
        lang: "en",
        avoidClosures,
      });
      expect(isRecentMapDataQueryKey(key)).toBe(
        !avoidClosures && (mode === "walking" || mode === "cycling"),
      );
    }
  }
  expect(isRecentMapDataQueryKey(["route", "legacy"])).toBe(false);
});
