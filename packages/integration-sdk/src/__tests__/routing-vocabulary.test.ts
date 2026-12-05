import { maneuverIconName } from "@openmapx/core/navigation";
import { describe, expect, it } from "vitest";
import * as routing from "../routing";

describe("routing maneuver vocabulary", () => {
  it("exports the existing host/provider maneuver types without narrowing RouteStep", () => {
    expect(routing.ROUTE_MANEUVER_TYPES).toEqual([
      "depart",
      "arrive",
      "turn",
      "continue",
      "new name",
      "merge",
      "on ramp",
      "off ramp",
      "fork",
      "end of road",
      "use lane",
      "notification",
      "roundabout",
      "rotary",
      "roundabout turn",
      "exit roundabout",
      "exit rotary",
      "keep",
      "stairs",
      "elevator",
    ]);
    const future: routing.RouteStep["maneuver"] = {
      type: "future maneuver",
      modifier: "future modifier",
    };
    expect(future.type).toBe("future maneuver");
  });

  it("exports directional modifiers understood by shared web and mobile glyphs", () => {
    expect(routing.ROUTE_MANEUVER_MODIFIERS).toEqual([
      "uturn",
      "sharp right",
      "right",
      "slight right",
      "straight",
      "slight left",
      "left",
      "sharp left",
    ]);
    for (const modifier of routing.ROUTE_MANEUVER_MODIFIERS) {
      expect(maneuverIconName({ type: "turn", modifier })).toBeTruthy();
    }
    expect(maneuverIconName({ type: "turn", modifier: "uturn" })).toBe("UTurnLeft");
  });
});
