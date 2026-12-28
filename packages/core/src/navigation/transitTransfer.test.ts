import type { TripLeg } from "@openmapx/mobility-core/transit";
import { describe, expect, it } from "vitest";
import {
  continuingRideFor,
  itineraryTransferRisk,
  nextTransferFor,
  onwardConnection,
} from "./transitConnection";

const AT = "2026-10-07T08:20:00Z";

function transitLeg(shortName: string): TripLeg {
  return {
    mode: "rail",
    startTime: "",
    endTime: "",
    from: { name: "A", lat: 0, lng: 0 },
    to: { name: "B", lat: 0, lng: 0 },
    route: { shortName, longName: "", color: undefined },
    geometry: { type: "LineString", coordinates: [] },
  };
}

function walkLeg(durationSeconds: number): TripLeg {
  return {
    mode: "walking",
    startTime: "",
    endTime: "",
    from: { name: "A", lat: 0, lng: 0 },
    to: { name: "B", lat: 0, lng: 0 },
    geometry: { type: "LineString", coordinates: [] },
    durationSeconds,
  };
}

describe("nextTransferFor", () => {
  it("finds the next transit leg across an intervening walk and sums the walk time", () => {
    const legs = [transitLeg("RE1"), walkLeg(180), transitLeg("S12")];
    const transfer = nextTransferFor(legs, 0);
    expect(transfer?.nextLeg.route?.shortName).toBe("S12");
    expect(transfer?.walkSeconds).toBe(180);
  });

  it("returns a zero walk when the next transit leg is adjacent", () => {
    const legs = [transitLeg("RE1"), transitLeg("RB33")];
    expect(nextTransferFor(legs, 0)).toEqual({
      nextLeg: expect.objectContaining({ route: expect.objectContaining({ shortName: "RB33" }) }),
      walkSeconds: 0,
    });
  });

  it("sees no change where the same vehicle continues as the next ride", () => {
    const legs = [transitLeg("RE1"), { ...transitLeg("RB33"), interlineWithPrevious: true }];
    expect(continuingRideFor(legs, 0)?.route?.shortName).toBe("RB33");
    expect(nextTransferFor(legs, 0)).toBeNull();
    expect(
      itineraryTransferRisk(legs.map((leg) => ({ ...leg, startTime: AT, endTime: AT }))),
    ).toBeNull();
  });

  it("has the rider leave the vehicle when its onward ride is cancelled", () => {
    const next = { ...transitLeg("RB33"), interlineWithPrevious: true, cancelled: true };
    const legs = [transitLeg("RE1"), next];
    expect(continuingRideFor(legs, 0)).toBeNull();
    expect(nextTransferFor(legs, 0)?.nextLeg).toBe(next);
  });

  it("returns null when the current leg is the last ride", () => {
    const legs = [transitLeg("RE1"), walkLeg(120)];
    expect(nextTransferFor(legs, 0)).toBeNull();
  });
});

it("subtracts only the remaining walk after the train reaches the alighting stop", () => {
  const arrival = Date.parse("2026-03-10T10:20:00Z");
  const legs = [
    { ...transitLeg("RE1"), endTime: "2026-03-10T10:20:00Z" },
    walkLeg(180),
    { ...transitLeg("RE2"), startTime: "2026-03-10T10:26:00Z" },
  ];
  const riskAt = (seconds: number) =>
    onwardConnection({ legs }, [], 0, arrival + seconds * 1000, arrival)?.risk;
  expect(riskAt(60)).toEqual({ level: "ok", bufferSeconds: 180 });
  expect(riskAt(185)).toEqual({ level: "ok", bufferSeconds: 175 });
  expect(riskAt(365)).toEqual({ level: "missed", bufferSeconds: -5 });
});
