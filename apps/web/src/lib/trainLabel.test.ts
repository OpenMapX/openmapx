import type { TripLeg } from "@openmapx/mobility-core/transit";
import { describe, expect, it } from "vitest";
import { trainLabel } from "./trainLabel";

const label = (shortName: string, tripShortName?: string, category?: string) =>
  trainLabel({
    mode: "rail",
    route: { shortName, longName: "" },
    tripShortName,
    category,
  } as TripLeg);

describe("trainLabel", () => {
  it("joins the category and the train number", () => {
    expect(label("RE1", "10123", "RE")).toBe("RE 10123");
    expect(label("RE1", "10123")).toBe("10123");
    expect(label("RE1")).toBe("");
  });

  it("leaves out a number the line's name already has", () => {
    expect(label("ICE 203", "203")).toBe("");
    expect(label("RE120", "12")).toBe("12");
  });
});
