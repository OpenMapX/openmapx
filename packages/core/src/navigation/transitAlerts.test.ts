import type { ServiceAlert, TripLeg } from "@openmapx/mobility-core/transit";
import { describe, expect, it } from "vitest";
import { collectActiveAlerts } from "./transitConnection";

function alert(id: string, severity: ServiceAlert["severity"]): ServiceAlert {
  return {
    id,
    providers: [],
    severity,
    title: id,
    affectedRouteIds: [],
    affectedStopIds: [],
    activePeriods: [],
  };
}

function leg(alerts?: ServiceAlert[], overrides: Partial<TripLeg> = {}): TripLeg {
  return {
    mode: "rail",
    startTime: "",
    endTime: "",
    from: { name: "A", lat: 0, lng: 0 },
    to: { name: "B", lat: 0, lng: 0 },
    geometry: { type: "LineString", coordinates: [] },
    route: { shortName: "S1", longName: "" },
    alerts,
    ...overrides,
  };
}

describe("collectActiveAlerts", () => {
  it("gathers alerts from the current and upcoming legs, most severe first", () => {
    const legs = [
      leg([alert("past", "severe")]),
      leg([alert("info1", "info")]),
      leg([alert("severe1", "severe"), alert("warn1", "warning")]),
    ];
    const result = collectActiveAlerts(legs, 1).map(({ alert }) => alert.id);
    expect(result).toEqual(["severe1", "warn1", "info1"]);
    // The passed leg's alert must not appear.
    expect(result).not.toContain("past");
  });

  it("tells an alert of several legs once, for the first ride that it is about", () => {
    const shared = alert("dup", "warning");
    const walk = leg([shared], { mode: "walking", route: undefined });
    const ride = leg([{ ...shared }]);
    expect(collectActiveAlerts([walk, ride, leg([shared])], 0)).toEqual([
      { alert: shared, leg: ride },
    ]);
    expect(collectActiveAlerts([walk], 0)).toEqual([{ alert: shared, leg: walk }]);
  });

  it("leaves out what is no alert, or cannot be ranked or shown", () => {
    const info = alert("info", "info");
    const legs = [
      leg([
        null,
        "none",
        { severity: "severe", title: "No id" },
        { ...info, id: "untitled", title: undefined },
        { ...info, id: "unranked", severity: "new" },
        { ...info, id: "inherited", severity: "constructor" },
        { ...info, id: "structured", description: { en: "text" } },
        info,
      ] as unknown as ServiceAlert[]),
      leg("none" as unknown as ServiceAlert[]),
    ];
    expect(collectActiveAlerts(legs, 0).map(({ alert }) => alert.id)).toEqual(["info"]);
  });

  it("returns an empty list when there are no alerts", () => {
    expect(collectActiveAlerts([leg(), leg()], 0)).toEqual([]);
  });
});
