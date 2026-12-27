import type { TripItinerary, TripLeg } from "@openmapx/mobility-core/transit";
import { describe, expect, it } from "vitest";
import { SAMPLE_TRANSIT_ITINERARY } from "./TransitRouteView.fixtures";
import {
  brokenRequirements,
  getBikeStatus,
  getWheelchairStatus,
  unconfirmedBikeRides,
} from "./transitAccessibility";

const leg = SAMPLE_TRANSIT_ITINERARY.legs[0];
describe("wheelchair presentation semantics", () => {
  it.each([
    [false, { instance: "mo" }, undefined, "unconfirmed"],
    [false, { source: "ms" }, undefined, "unconfirmed"],
    [false, { source: "transitous" }, undefined, "unconfirmed"],
    [false, { source: "transit-motis-local" }, undefined, "unconfirmed"],
    [false, {}, "mo:trip", "unconfirmed"],
    [false, {}, "ms:trip", "unconfirmed"],
    [false, { source: "otp" }, "otp:trip", "inaccessible"],
    [false, {}, undefined, "inaccessible"],
    [true, { instance: "mo" }, undefined, "accessible"],
    [undefined, { instance: "mo" }, undefined, undefined],
  ] as const)(
    "interprets flag %s, context %j, trip %s as %s",
    (flag, context, tripId, expected) => {
      expect(
        getWheelchairStatus(
          { ...leg, wheelchairAccessible: flag, tripId } as TripLeg,
          context as Pick<TripItinerary, "source" | "instance">,
        ),
      ).toBe(expected);
    },
  );
});

describe("bicycle rules and required options", () => {
  const ride = { ...leg, route: { shortName: "RE 5", longName: "" }, tripId: undefined } as TripLeg;
  const trip = (source: string, overrides: Partial<TripLeg>, required: string[]) =>
    ({
      ...SAMPLE_TRANSIT_ITINERARY,
      source,
      legs: [{ ...ride, ...overrides }],
      invalidRequirements: required,
    }) as TripItinerary;

  it("takes a MOTIS no for an unknown rule and that of another planner at its word", () => {
    const status = (bikesAllowed: boolean | undefined, source: string) =>
      getBikeStatus({ ...ride, bikesAllowed }, { source });
    expect(status(false, "transitous")).toBe("unconfirmed");
    expect(status(false, "otp")).toBe("refused");
    expect(status(true, "transitous")).toBe("allowed");
    expect(status(undefined, "transitous")).toBeUndefined();
  });

  it("counts unconfirmed rides only when a bike comes along", () => {
    const noBikes = { bikesAllowed: false };
    expect(unconfirmedBikeRides(trip("transitous", noBikes, ["bikeTransport"]))).toBe(1);
    expect(unconfirmedBikeRides(trip("transitous", noBikes, []))).toBe(0);
    expect(unconfirmedBikeRides(trip("otp", noBikes, ["bikeTransport"]))).toBe(0);
  });

  it("calls a requirement broken only when the timetable says so", () => {
    const flags = { bikesAllowed: false, wheelchairAccessible: false };
    const required = ["wheelchairRequired", "bikeTransport", "maxTransfers"];
    expect(brokenRequirements(trip("transitous", flags, required))).toEqual(["maxTransfers"]);
    expect(brokenRequirements(trip("otp", flags, required))).toEqual(required);
  });
});
