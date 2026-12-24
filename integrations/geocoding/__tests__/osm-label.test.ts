import { describe, expect, it } from "vitest";
import { resolveOsmLabel } from "../osm-label.js";

describe("resolveOsmLabel", () => {
  it.each([
    ["amenity", "cafe", "Cafe"],
    ["shop", "crêpe_stand", "Crêpe Stand"],
    ["shop", "farm-gate", "Farm-Gate"],
    ["craft", "yes", "Craft"],
  ])("labels %s=%s as %s", (osmClass, osmType, label) => {
    expect(resolveOsmLabel(osmClass, osmType)).toBe(label);
  });
});
