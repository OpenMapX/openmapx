import type { Waypoint } from "@openmapx/core";
import { describe, expect, it } from "vitest";
import {
  buildGroundRequest,
  drivingWallClocks,
  placedCoordinates,
  tripComplete,
  tripWallClocks,
} from "./directionsRequests";

const stop = (id: string, coords: [number, number] | null): Waypoint => ({
  id,
  coords,
  label: id,
  type: "waypoint",
});
const BERLIN: [number, number] = [13.4, 52.52];
const LISBON: [number, number] = [-9.14, 38.72];

describe("placedCoordinates and tripComplete", () => {
  it("routes to a known entrance while retaining the selected point", () => {
    const destination: Waypoint = {
      ...stop("b", BERLIN),
      place: { placeId: "osm:node/9", routingEntrance: [13.4001, 52.52] },
    };
    expect(placedCoordinates([stop("a", LISBON), destination])).toEqual([LISBON, [13.4001, 52.52]]);
    expect(destination.coords).toEqual(BERLIN);
  });
  it("keeps placed stops in order and needs two placed stops", () => {
    const trip = [stop("a", BERLIN), stop("b", null), stop("c", LISBON)];
    expect(placedCoordinates(trip)).toEqual([BERLIN, LISBON]);
    expect(tripComplete(trip)).toBe(false);
    expect(tripComplete([stop("a", BERLIN), stop("c", LISBON)])).toBe(true);
    expect(tripComplete([stop("a", BERLIN)])).toBe(false);
  });
});

describe("drivingWallClocks", () => {
  const at = new Date(2026, 10, 20, 8, 5);

  it("states a departure or a deadline for timed ground modes", () => {
    expect(drivingWallClocks("driving", "depart", at)).toEqual({ departAt: "2026-11-20T08:05" });
    expect(drivingWallClocks("motorcycle", "arrive", at)).toEqual({
      arriveBy: "2026-11-20T08:05",
    });
  });

  it("states nothing for now, a missing time or an untimed mode", () => {
    expect(drivingWallClocks("driving", "now", at)).toEqual({});
    expect(drivingWallClocks("driving", "depart", null)).toEqual({});
    expect(drivingWallClocks("cycling", "depart", at)).toEqual({});
    expect(tripWallClocks("depart", at)).toEqual({ departAt: "2026-11-20T08:05" });
  });
});

describe("buildGroundRequest", () => {
  it("carries every option the displayed route was planned with", () => {
    expect(
      buildGroundRequest({
        mode: "cycling",
        avoidHighways: true,
        avoidTolls: false,
        avoidFerries: true,
        bikeProfile: "road",
        bikePreferQuietRoads: true,
        avoidClosures: true,
        units: "imperial",
        lang: "de",
        departAt: "2026-11-20T08:05",
      }),
    ).toEqual({
      mode: "cycling",
      // As `useDirections` sends it: highways are for motorised modes only.
      avoidHighways: false,
      avoidTolls: false,
      avoidFerries: true,
      bikeProfile: "road",
      bikeHillPreference: undefined,
      bikePreferQuietRoads: true,
      bikePreferSmoothSurfaces: undefined,
      bikeSpeedKmh: undefined,
      avoidClosures: true,
      units: "imperial",
      lang: "de",
      departAt: "2026-11-20T08:05",
      arriveBy: undefined,
    });
  });
});

describe("highway and toll avoidance", () => {
  const base = {
    avoidHighways: true,
    avoidTolls: true,
    avoidFerries: true,
    avoidClosures: false,
    units: "metric" as const,
    lang: "en",
  };
  it.each([
    ["driving", true],
    ["motorcycle", true],
    ["cycling", false],
    ["walking", false],
  ] as const)("is honoured for %s: %s", (mode, honoured) => {
    expect(buildGroundRequest({ ...base, mode })).toMatchObject({
      avoidHighways: honoured,
      avoidTolls: honoured,
      avoidFerries: true,
    });
  });
});
