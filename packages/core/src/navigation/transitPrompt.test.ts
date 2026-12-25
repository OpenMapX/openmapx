import type { TripLeg } from "@openmapx/mobility-core/transit";
import { describe, expect, it } from "vitest";
import type { TransitLegCapture } from "./mobileProtocol";
import { nextTransferFor } from "./transitConnection";
import { transitAlightPrompt, transitBoardPrompt } from "./transitPrompt";

function ride(shortName: string, to: string, overrides: Partial<TripLeg> = {}): TripLeg {
  return {
    mode: "rail",
    tripId: `trip-${shortName}`,
    startTime: "",
    endTime: "",
    from: { name: "Hauptbahnhof", lat: 0, lng: 0, platformCode: "3" },
    to: { name: to, lat: 0, lng: 0 },
    route: { shortName, longName: "", color: undefined },
    headsign: "Wiesbaden",
    geometry: { type: "LineString", coordinates: [] },
    ...overrides,
  };
}

const walk: TripLeg = {
  mode: "walking",
  startTime: "",
  endTime: "",
  from: { name: "A", lat: 0, lng: 0 },
  to: { name: "B", lat: 0, lng: 0 },
  geometry: { type: "LineString", coordinates: [] },
};

describe("transitBoardPrompt", () => {
  it("names the line, its destination sign and the platform", () => {
    expect(transitBoardPrompt(ride("S1", "Messe"), 1, [])).toEqual({
      kind: "board",
      line: "S1",
      destination: "Wiesbaden",
      platform: "3",
    });
  });

  it("names the last stop when the ride has no destination sign", () => {
    const leg = ride("S1", "Messe", { headsign: undefined });
    expect(transitBoardPrompt(leg, 0, [])).toMatchObject({ destination: "Messe" });
  });

  it("prefers the platform a live update gave the captured boarding stop", () => {
    const captures: TransitLegCapture[] = [
      {
        legIndex: 0,
        tripId: "trip-S1",
        capturedAtMs: 0,
        status: "captured",
        stops: [
          { stopId: "a", name: "Hauptbahnhof", lat: 0, lng: 0, platform: "7" },
          { stopId: "b", name: "Messe", lat: 0, lng: 0 },
        ],
      },
    ];
    expect(transitBoardPrompt(ride("S1", "Messe"), 0, captures)).toMatchObject({ platform: "7" });
  });

  it("has nothing to say for a walk, a cancelled ride, or a missing name", () => {
    const legs = [
      walk,
      ride("S1", "Messe", { cancelled: true }),
      ride("", "Messe"),
      ride("S1", "", { headsign: undefined }),
    ];
    for (const leg of legs) expect(transitBoardPrompt(leg, 0, [])).toBeNull();
  });
});

describe("transitAlightPrompt", () => {
  const promptFor = (...legs: [TripLeg, ...TripLeg[]]) =>
    transitAlightPrompt(legs[0], nextTransferFor(legs, 0));

  it("names the stop on the last ride", () => {
    expect(promptFor(ride("S1", "Messe"), walk)).toEqual({ kind: "alight", stop: "Messe" });
  });

  it("names the next line when the rider changes, with or without a walk between", () => {
    const change = { kind: "transfer", stop: "Messe", line: "U4" };
    expect(promptFor(ride("S1", "Messe"), walk, ride("U4", "Zoo"))).toEqual(change);
    expect(promptFor(ride("S1", "Messe"), ride("U4", "Zoo"))).toEqual(change);
  });

  it("does not send the rider to a cancelled or nameless ride", () => {
    for (const next of [ride("U4", "Zoo", { cancelled: true }), ride("", "Zoo")])
      expect(promptFor(ride("S1", "Messe"), next)).toEqual({ kind: "alight", stop: "Messe" });
  });

  it("has nothing to say for a cancelled ride or a nameless stop", () => {
    expect(promptFor(ride("S1", "Messe", { cancelled: true }))).toBeNull();
    expect(promptFor(ride("S1", ""))).toBeNull();
  });
});
