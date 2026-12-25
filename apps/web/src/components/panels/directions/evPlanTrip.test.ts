import type { EvDirectionsResult, EvPlanWarning, Waypoint } from "@openmapx/core";
import { describe, expect, it } from "vitest";
import { evPlanTrip } from "./evPlanTrip";

const waypoints: Waypoint[] = [
  { id: "a", label: "Berlin", coords: [13.3, 52.5], type: "origin" },
  { id: "b", label: "Munich", coords: [11.5, 48.1], type: "destination" },
];

function plan(stopCount: number, warnings: EvPlanWarning[] = []): EvDirectionsResult {
  return {
    waypoints: [
      [13.3, 52.5],
      [11.5, 48.1],
    ],
    routes: [
      { mode: "driving", distance: 584_000, duration: 21_600, geometry: [], legs: [], steps: [] },
    ],
    activeRouteIndex: 0,
    stops: Array.from({ length: stopCount }, (_, i) => ({
      station: { id: `charger-${i}`, name: `Charger ${i}`, coordinates: [12, 51 - i / 10] },
      connector: "ccs2",
      powerKw: 300,
      arriveSocPct: 12,
      departSocPct: 80,
      chargeSeconds: 1500,
      addedKwh: 40,
      attributions: [],
    })),
    totals: { driveSeconds: 21_600, chargeSeconds: 1500 * stopCount, energyKwh: 110 },
    warnings,
  };
}

describe("evPlanTrip", () => {
  it("leads from the start by way of each charging stop to the destination", () => {
    const trip = evPlanTrip(plan(2, [{ kind: "tight-margin", legIndex: 2 }]), waypoints);
    expect(trip?.waypoints.map(({ label, coords }) => [label, coords])).toEqual([
      ["Berlin", [13.3, 52.5]],
      ["Charger 0", [12, 51]],
      ["Charger 1", [12, 50.9]],
      ["Munich", [11.5, 48.1]],
    ]);
  });

  it("credits the sources of the charging stops", () => {
    const planned = plan(1);
    const [stop] = planned.stops;
    const register = { sourceId: "register", name: "Charging register" };
    if (stop) stop.attributions = [register];
    expect(evPlanTrip(planned, waypoints)?.stopAttributions).toEqual([register]);
  });

  it("is the plain drive when no charging is needed", () => {
    expect(evPlanTrip(plan(0), waypoints)?.waypoints).toEqual(waypoints);
  });

  it.each([
    { kind: "unreachable", afterStopIndex: 0 },
    { kind: "no-allowed-network", afterStopIndex: 0 },
  ] as const)("is none when the plan ends early: $kind", (warning) => {
    expect(evPlanTrip(plan(1, [warning]), waypoints)).toBeNull();
  });

  it("is none when a trip cannot hold all the stops", () => {
    expect(evPlanTrip(plan(8), waypoints)?.waypoints).toHaveLength(10);
    expect(evPlanTrip(plan(9), waypoints)).toBeNull();
  });
});
