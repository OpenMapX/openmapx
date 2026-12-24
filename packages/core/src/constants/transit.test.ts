import type { TripItinerary } from "@openmapx/mobility-core/transit";
import { describe, expect, it } from "vitest";
import {
  applyDeutschlandticketFilter,
  DEUTSCHLANDTICKET_MOTIS_MODES,
  MODE_COLORS,
  preferredModesToMotis,
  rankItineraries,
  routeColor,
  TRANSIT_ACCESS_MOTIS_MODES,
  TRANSIT_ACCESS_OPTIONS,
} from "./transit";

function itin(partial: Partial<TripItinerary>): TripItinerary {
  return {
    duration: 1800,
    startTime: "2026-06-01T10:00:00Z",
    endTime: "2026-06-01T10:30:00Z",
    transfers: 0,
    walkDistance: 0,
    legs: [],
    ...partial,
  } as TripItinerary;
}

describe("routeColor", () => {
  it("draws a route in its own colour, with or without a leading #", () => {
    expect(routeColor({ color: "0055AA", mode: "tram" })).toBe("#0055AA");
    expect(routeColor({ color: "#0055AA", mode: "tram" })).toBe("#0055AA");
  });

  it("falls back to the mode for anything but hex digits", () => {
    for (const color of ["", null, "red", "0055AA;background:url(https://example.org/)"])
      expect(routeColor({ color, mode: "tram" })).toBe(MODE_COLORS.tram);
    expect(routeColor({ color: "red" }, "#111111")).toBe("#111111");
  });
});

describe("preferredModesToMotis", () => {
  it("returns undefined when nothing is selected (falls back to TRANSIT)", () => {
    expect(preferredModesToMotis([])).toBeUndefined();
  });

  it("expands a single preference to its MOTIS modes", () => {
    expect(preferredModesToMotis(["subway"])).toEqual(["SUBWAY"]);
    expect(preferredModesToMotis(["bus"])).toEqual(["BUS", "COACH"]);
  });

  it("unions multiple preferences without duplicates", () => {
    const modes = preferredModesToMotis(["bus", "tram"]);
    expect(modes).toEqual(["BUS", "COACH", "TRAM"]);
  });

  it("keeps subway and train distinct (train excludes SUBWAY)", () => {
    expect(preferredModesToMotis(["train"])).not.toContain("SUBWAY");
    expect(preferredModesToMotis(["train"])).toContain("REGIONAL_RAIL");
  });
});

describe("applyDeutschlandticketFilter", () => {
  it("uses the full covered set when no preference is given", () => {
    expect(applyDeutschlandticketFilter(undefined)).toEqual([...DEUTSCHLANDTICKET_MOTIS_MODES]);
    expect(applyDeutschlandticketFilter([])).toEqual([...DEUTSCHLANDTICKET_MOTIS_MODES]);
  });

  it("excludes long-distance modes (ICE/IC/Nightjet/FlixBus/airplane)", () => {
    const covered = applyDeutschlandticketFilter(undefined);
    for (const excluded of ["HIGHSPEED_RAIL", "LONG_DISTANCE", "NIGHT_RAIL", "COACH", "AIRPLANE"]) {
      expect(covered).not.toContain(excluded);
    }
  });

  it("intersects an existing preference, dropping excluded modes", () => {
    // "Train" expands to ICE/IC/Nightjet long-distance + the regional modes; only
    // the regional rail modes (RE/RB + S-Bahn) are Deutschlandticket-covered, so
    // those survive the filter while the long-distance modes are dropped.
    const trainModes = preferredModesToMotis(["train"]);
    expect(applyDeutschlandticketFilter(trainModes)).toEqual([
      "REGIONAL_FAST_RAIL",
      "REGIONAL_RAIL",
      "SUBURBAN",
    ]);
  });

  it("drops COACH from a Bus preference but keeps BUS", () => {
    const busModes = preferredModesToMotis(["bus"]);
    expect(applyDeutschlandticketFilter(busModes)).toEqual(["BUS"]);
  });

  it("falls back to the full covered set when the intersection is empty", () => {
    expect(applyDeutschlandticketFilter(["HIGHSPEED_RAIL", "LONG_DISTANCE"])).toEqual([
      ...DEUTSCHLANDTICKET_MOTIS_MODES,
    ]);
  });
});

describe("rankItineraries", () => {
  const fastManyTransfers = itin({ duration: 1000, transfers: 3, walkDistance: 100 });
  const slowFewTransfers = itin({ duration: 2000, transfers: 0, walkDistance: 800 });
  const midLittleWalk = itin({ duration: 1500, transfers: 1, walkDistance: 50 });
  const list = [fastManyTransfers, slowFewTransfers, midLittleWalk];

  it("leaves order untouched for 'best'", () => {
    expect(rankItineraries(list, "best")).toBe(list);
  });

  it("'fewerTransfers' sorts by transfers then duration", () => {
    const tied = itin({ duration: 1200, transfers: 1, walkDistance: 80 });
    const input = [...list, tied];
    const ranked = rankItineraries(input, "fewerTransfers");
    expect(ranked).toEqual([slowFewTransfers, tied, midLittleWalk, fastManyTransfers]);
    expect(input).toEqual([...list, tied]);
  });

  it("'lessWalking' sorts by walk distance then duration", () => {
    const tied = itin({ duration: 1200, transfers: 2, walkDistance: 50 });
    expect(rankItineraries([...list, tied], "lessWalking")).toEqual([
      tied,
      midLittleWalk,
      fastManyTransfers,
      slowFewTransfers,
    ]);
  });
});

describe("TRANSIT_ACCESS_MOTIS_MODES", () => {
  // MOTIS v2.10.2 (validated live in spike 016) rejects BIKE_RENTAL with HTTP 500
  // ("enum ModeEnum: unknown value BIKE_RENTAL"). The correct shared-mobility enum
  // is RENTAL. This guard stops a regression that would 500 every bike-access plan.
  it("never uses the invalid BIKE_RENTAL enum (MOTIS rejects it)", () => {
    for (const mode of TRANSIT_ACCESS_OPTIONS) {
      const m = TRANSIT_ACCESS_MOTIS_MODES[mode];
      const all = [
        ...(m.preTransitModes ?? []),
        ...(m.postTransitModes ?? []),
        ...(m.directModes ?? []),
      ];
      expect(all).not.toContain("BIKE_RENTAL");
    }
  });

  it("walk sends no pre/post/direct modes (MOTIS default)", () => {
    expect(TRANSIT_ACCESS_MOTIS_MODES.walk).toEqual({});
  });

  it("own bike never enables unconstrained rental access", () => {
    expect(TRANSIT_ACCESS_MOTIS_MODES.bike).toEqual({
      preTransitModes: ["BIKE"],
      postTransitModes: ["BIKE"],
      directModes: ["BIKE"],
    });
  });

  it("shared modes use RENTAL but remain explicit form-factor choices", () => {
    expect(TRANSIT_ACCESS_MOTIS_MODES.bike_share.preTransitModes).toEqual(["RENTAL"]);
    expect(TRANSIT_ACCESS_MOTIS_MODES.scooter_share.preTransitModes).toEqual(["RENTAL"]);
    expect(TRANSIT_ACCESS_MOTIS_MODES.car_share.preTransitModes).toEqual(["RENTAL"]);
  });

  it("car uses CAR_PARKING for access (park-and-ride) and CAR for direct", () => {
    expect(TRANSIT_ACCESS_MOTIS_MODES.car).toEqual({
      preTransitModes: ["CAR_PARKING"],
      postTransitModes: ["CAR_PARKING"],
      directModes: ["CAR"],
    });
  });
});
