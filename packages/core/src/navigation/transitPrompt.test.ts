import type { TripItinerary, TripLeg } from "@openmapx/mobility-core/transit";
import { describe, expect, it } from "vitest";
import type { TransitLegCapture } from "./mobileProtocol";
import { continuingRideFor, nextTransferFor } from "./transitConnection";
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
  const promptFor = (leg: TripLeg, captures: TransitLegCapture[] = [], refreshedAt?: string) =>
    transitBoardPrompt({ legs: [leg], refreshedAt } as TripItinerary, 0, captures);

  it("names the line, its destination sign and the platform", () => {
    expect(promptFor(ride("S1", "Messe"))).toEqual({
      kind: "board",
      line: "S1",
      destination: "Wiesbaden",
      platform: "3",
    });
  });

  it("names the last stop when the ride has no destination sign", () => {
    const leg = ride("S1", "Messe", { headsign: undefined });
    expect(promptFor(leg)).toMatchObject({ destination: "Messe" });
  });

  /** The separately fetched stops, with the platform they give for boarding. */
  const stopsFrom = (platform: string): TransitLegCapture[] => [
    {
      legIndex: 0,
      tripId: "trip-S1",
      capturedAtMs: 0,
      status: "captured",
      stops: [
        { stopId: "a", name: "Hauptbahnhof", lat: 0, lng: 0, platform },
        { stopId: "b", name: "Messe", lat: 0, lng: 0 },
      ],
    },
  ];

  it("prefers the platform a live update gave the captured boarding stop", () => {
    expect(promptFor(ride("S1", "Messe"), stopsFrom("7"))).toMatchObject({
      platform: "7",
    });
  });

  it.each([
    ["3", undefined],
    ["7", undefined],
    ["4", "4"],
    ["4 A-B", "4 A-B"],
  ])(
    "when the trip reports a move to platform 4 and its stops say %s, names %s",
    (stops, platform) => {
      const moved = ride("S1", "Messe");
      moved.from = { ...moved.from, platformCode: "4", scheduledPlatformCode: "3" };
      expect(promptFor(moved, stopsFrom(stops))?.platform).toBe(platform);
    },
  );

  it("names the platform of a trip that is newer than its stops", () => {
    const moved = ride("S1", "Messe");
    moved.from = { ...moved.from, platformCode: "4", scheduledPlatformCode: "3" };
    expect(promptFor(moved, stopsFrom("3"), "2026-06-18T12:00:00Z")?.platform).toBe("4");
  });

  it("has nothing to say for a walk, a cancelled ride, or a missing name", () => {
    const legs = [
      walk,
      ride("S1", "Messe", { cancelled: true }),
      ride("", "Messe"),
      ride("S1", "", { headsign: undefined }),
    ];
    for (const leg of legs) expect(promptFor(leg)).toBeNull();
  });
});

describe("transitAlightPrompt", () => {
  const promptFor = (...legs: [TripLeg, ...TripLeg[]]) =>
    transitAlightPrompt(legs[0], nextTransferFor(legs, 0), continuingRideFor(legs, 0));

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

  it("keeps the rider aboard where the vehicle continues as another line", () => {
    const onward = (overrides: Partial<TripLeg> = {}) =>
      ride("U4", "Zoo", { interlineWithPrevious: true, ...overrides });
    expect(promptFor(ride("S1", "Messe"), onward())).toEqual({
      kind: "stay",
      stop: "Messe",
      line: "U4",
    });
    expect(promptFor(ride("S1", "Messe"), onward({ cancelled: true }))).toEqual({
      kind: "alight",
      stop: "Messe",
    });
    // Never "get off", even when the onward line has no name to say.
    expect(promptFor(ride("S1", "Messe"), onward({ route: undefined }))).toBeNull();
  });

  it("has nothing to say for a cancelled ride or a nameless stop", () => {
    expect(promptFor(ride("S1", "Messe", { cancelled: true }))).toBeNull();
    expect(promptFor(ride("S1", ""))).toBeNull();
  });
});
