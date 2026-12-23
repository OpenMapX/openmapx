import { describe, expect, it } from "vitest";
import { buildArrivalContext } from "./routeArrival";

const BERLIN: [number, number] = [13.4, 52.52];
const LISBON: [number, number] = [-9.14, 38.72];

describe("buildArrivalContext", () => {
  const ends = { origin: BERLIN, destination: LISBON };

  it("reads arrivals from now in the destination's zone", () => {
    expect(buildArrivalContext({ mode: "driving", timeMode: "now", ...ends })).toEqual({
      kind: "now",
      destinationTimeZone: "Europe/Lisbon",
    });
  });

  it("reads a departure in the origin's zone and a deadline in the destination's", () => {
    expect(
      buildArrivalContext({
        mode: "driving",
        timeMode: "depart",
        departAt: "2026-11-20T08:05",
        ...ends,
      }),
    ).toEqual({
      kind: "departAt",
      wallClock: "2026-11-20T08:05",
      originTimeZone: "Europe/Berlin",
      destinationTimeZone: "Europe/Lisbon",
    });
    expect(
      buildArrivalContext({
        mode: "motorcycle",
        timeMode: "arrive",
        arriveBy: "2026-11-20T18:00",
        ...ends,
      }),
    ).toEqual({
      kind: "arriveBy",
      wallClock: "2026-11-20T18:00",
      destinationTimeZone: "Europe/Lisbon",
    });
  });

  it("states no arrival for untimed modes or a timed mode still waiting for its time", () => {
    expect(buildArrivalContext({ mode: "walking", timeMode: "now", ...ends })).toBeUndefined();
    expect(buildArrivalContext({ mode: "driving", timeMode: "depart", ...ends })).toBeUndefined();
  });
});
