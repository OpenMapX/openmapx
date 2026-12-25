import { describe, expect, it } from "vitest";
import { buildArrivalContext } from "./routeArrival";

const BERLIN: [number, number] = [13.4, 52.52];
const LISBON: [number, number] = [-9.14, 38.72];

describe("buildArrivalContext", () => {
  const ends = { origin: BERLIN, destination: LISBON };

  it("reads arrivals from now in the destination's zone", () => {
    expect(buildArrivalContext({ timeMode: "now", ...ends })).toEqual({
      kind: "now",
      destinationTimeZone: "Europe/Lisbon",
    });
  });

  it("reads a departure in the origin's zone and a deadline in the destination's", () => {
    expect(
      buildArrivalContext({ timeMode: "depart", departAt: "2026-11-20T08:05", ...ends }),
    ).toEqual({
      kind: "departAt",
      wallClock: "2026-11-20T08:05",
      originTimeZone: "Europe/Berlin",
      destinationTimeZone: "Europe/Lisbon",
    });
    expect(
      buildArrivalContext({ timeMode: "arrive", arriveBy: "2026-11-20T18:00", ...ends }),
    ).toEqual({
      kind: "arriveBy",
      wallClock: "2026-11-20T18:00",
      originTimeZone: "Europe/Berlin",
      destinationTimeZone: "Europe/Lisbon",
    });
  });

  it("states no arrival while the trip still waits for its time", () => {
    expect(buildArrivalContext({ timeMode: "depart", ...ends })).toBeUndefined();
  });
});
