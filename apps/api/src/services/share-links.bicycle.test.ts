import { describe, expect, it } from "vitest";
import { validateRouteShare } from "./share-links";

const base = {
  version: 2,
  mode: "cycling",
  waypoints: [
    { lat: 50, lng: 6 },
    { lat: 51, lng: 7 },
  ],
};
describe("cycling share snapshots", () => {
  it("preserves optional preferences", () =>
    expect(
      validateRouteShare({
        ...base,
        bikeProfile: "road",
        bikeHillPreference: "avoid",
        bikePreferQuietRoads: true,
        bikePreferSmoothSurfaces: true,
        bikeSpeedKmh: 19.5,
      }),
    ).toMatchObject({
      bikeProfile: "road",
      bikeHillPreference: "avoid",
      bikePreferQuietRoads: true,
      bikePreferSmoothSurfaces: true,
      bikeSpeedKmh: 19.5,
    }));
  it.each([
    { bikeProfile: "car" },
    { bikeHillPreference: "flat" },
    { bikePreferQuietRoads: "true" },
    { bikePreferSmoothSurfaces: "true" },
    ...[null, "20", 0, 61, NaN, Infinity].map((bikeSpeedKmh) => ({ bikeSpeedKmh })),
  ])("rejects malformed fields %j", (fields) =>
    expect(validateRouteShare({ ...base, ...fields })).toBeNull(),
  );
  it("accepts the plain versioned route", () => expect(validateRouteShare(base)).toEqual(base));
  it("refuses a route without a version", () =>
    expect(validateRouteShare({ ...base, version: undefined })).toBeNull());
});
