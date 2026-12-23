import type { OjpTripLeg, OjpTripResult } from "@openmapx/mobility-formats";
import { describe, expect, it } from "vitest";
import { timeTripLegs } from "../trip-leg-times.js";

const place = { lat: 46.9, lng: 7.4, name: "Place" };

function leg(overrides: Partial<OjpTripLeg>): OjpTripLeg {
  return {
    attributeDetails: [],
    attributes: [],
    end: place,
    feasibility: [],
    guidanceTexts: [],
    intermediateCalls: [],
    kind: "transfer",
    projectionCoordinates: [],
    situationIds: [],
    start: place,
    ...overrides,
  };
}

function ride(departure?: string, arrival?: string): OjpTripLeg {
  return leg({
    alightCall: { arrivalTimetabled: arrival, name: "B" },
    boardCall: { departureTimetabled: departure, name: "A" },
    kind: "timed",
  });
}

const walk = (minutes?: number, overrides: Partial<OjpTripLeg> = {}) =>
  leg({ ...(minutes == null ? {} : { durationSeconds: minutes * 60 }), ...overrides });

function times(trip: Partial<OjpTripResult>): string[] | null {
  const clock = (time: string) => new Date(time).toISOString().slice(11, 16);
  return (
    timeTripLegs({ legs: [], ...trip })?.map(
      (entry) => `${clock(entry.startTime)}-${clock(entry.endTime)}`,
    ) ?? null
  );
}

describe("timeTripLegs", () => {
  it("places walks between the calls of the rides around them", () => {
    expect(
      times({
        legs: [
          walk(5),
          ride("2025-02-03T08:05:00Z", "2025-02-03T08:30:00Z"),
          walk(6),
          ride("2025-02-03T08:40:00Z", "2025-02-03T09:00:00Z"),
          walk(3),
        ],
        startTime: "2025-02-03T08:00:00Z",
      }),
    ).toEqual(["08:00-08:05", "08:05-08:30", "08:30-08:36", "08:40-09:00", "09:00-09:03"]);
  });

  it("counts back from the first ride when the trip names no start", () => {
    expect(
      times({ legs: [walk(2), walk(5), ride("2025-02-03T08:10:00Z", "2025-02-03T08:30:00Z")] }),
    ).toEqual(["08:03-08:05", "08:05-08:10", "08:10-08:30"]);
  });

  it("follows a delayed arrival into the transfer", () => {
    const late = ride("2025-02-03T08:05:00Z", "2025-02-03T08:30:00Z");
    if (late.alightCall) late.alightCall.arrivalEstimated = "2025-02-03T08:34:00Z";
    expect(times({ legs: [late, walk(6)] })).toEqual(["08:05-08:34", "08:34-08:40"]);
  });

  it("prefers the time window the supplier states for a leg", () => {
    expect(
      times({
        legs: [
          walk(4, {
            timeWindowEnd: "2025-02-03T08:09:00Z",
            timeWindowStart: "2025-02-03T08:01:00Z",
          }),
        ],
        startTime: "2025-02-03T08:00:00Z",
      }),
    ).toEqual(["08:01-08:05"]);
  });

  it("covers a trip on foot from its start time", () => {
    expect(times({ legs: [walk(12)], startTime: "2025-02-03T08:00:00Z" })).toEqual(["08:00-08:12"]);
    expect(times({ legs: [walk(12)], endTime: "2025-02-03T08:12:00Z" })).toEqual(["08:00-08:12"]);
  });

  it("lets a walk of unknown length fill the gap to the next ride", () => {
    expect(
      times({
        legs: [
          ride("2025-02-03T08:05:00Z", "2025-02-03T08:30:00Z"),
          walk(),
          ride("2025-02-03T08:40:00Z", "2025-02-03T09:00:00Z"),
        ],
      }),
    ).toEqual(["08:05-08:30", "08:30-08:40", "08:40-09:00"]);
  });

  it("ignores a time it cannot read instead of failing the whole answer", () => {
    const start = "2025-02-03T08:00:00Z";
    expect(times({ legs: [walk(5, { timeWindowStart: "soon" })], startTime: start })).toEqual([
      "08:00-08:05",
    ]);
    expect(times({ legs: [walk(5)], startTime: "soon" })).toBeNull();
    expect(times({ legs: [ride("soon", "later"), walk(5)] })).toBeNull();
  });

  it("does not invent times for a trip that states none", () => {
    expect(times({ legs: [walk(5), ride()] })).toBeNull();
  });
});
