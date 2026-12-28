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

it("keeps the original margin after a confirmed arrival, even past departure", () => {
  const arrival = Date.parse("2026-03-10T10:20:00Z");
  const legs = [
    { ...transitLeg("RE1"), endTime: "2026-03-10T10:20:00Z" },
    walkLeg(180),
    { ...transitLeg("RE2"), startTime: "2026-03-10T10:26:00Z" },
  ];
  const riskAt = (seconds: number) =>
    onwardConnection({ legs }, [], 0, arrival + seconds * 1000, arrival)?.risk;
  expect(riskAt(60)).toEqual({ level: "ok", bufferSeconds: 180 });
  expect(riskAt(185)).toEqual({ level: "ok", bufferSeconds: 180 });
  expect(riskAt(365)).toEqual({ level: "ok", bufferSeconds: 180 });
});

it("does not turn a zero-margin walk into a miss during the scheduled arrival minute", () => {
  const arrival = Date.parse(AT);
  const legs = [
    { ...transitLeg("RE1"), endTime: AT },
    walkLeg(180),
    { ...transitLeg("RE2"), startTime: "2026-10-07T08:23:00Z" },
  ];
  const riskAt = (seconds: number, reached = false) => {
    const clock = arrival + seconds * 1000;
    return onwardConnection({ legs }, [], 0, clock, reached ? clock : undefined)?.risk;
  };
  expect(riskAt(5)).toEqual({ level: "tight", bufferSeconds: 0 });
  expect(riskAt(59, true)).toEqual({ level: "tight", bufferSeconds: 0 });
  expect(riskAt(60)).toEqual({ level: "missed", bufferSeconds: -60 });
  expect(riskAt(61, true)).toEqual({ level: "missed", bufferSeconds: -61 });

  // An actual provider delay takes priority even within the same minute.
  legs[0] = { ...transitLeg("RE1"), endTime: "2026-10-07T08:20:05Z" };
  expect(riskAt(5)).toEqual({ level: "missed", bufferSeconds: -5 });
});

it("keeps a short walk at least as achievable as a longer one during the arrival minute", () => {
  const change = (walk: number, seconds: number) => {
    const legs = [
      { ...transitLeg("RE1"), endTime: AT },
      walkLeg(walk),
      { ...transitLeg("RE2"), startTime: "2026-10-07T08:23:00Z" },
    ];
    return onwardConnection({ legs }, [], 0, Date.parse(AT) + seconds * 1000)?.risk;
  };
  expect(change(170, 5)).toEqual({ level: "tight", bufferSeconds: 5 });
  expect(change(170, 30)).toEqual({ level: "tight", bufferSeconds: 0 });
  expect(change(180, 30)).toEqual({ level: "tight", bufferSeconds: 0 });
  expect(change(181, 30)?.level).toBe("missed");
  expect(change(170, 60)?.level).toBe("missed");
});

it("still flags a departure that has passed within the scheduled arrival minute", () => {
  const legs = [
    { ...transitLeg("RE1"), endTime: AT },
    { ...transitLeg("RE2"), startTime: "2026-10-07T08:20:15Z" },
  ];
  expect(onwardConnection({ legs }, [], 0, Date.parse(AT) + 20_000)?.risk.level).toBe("missed");
});
