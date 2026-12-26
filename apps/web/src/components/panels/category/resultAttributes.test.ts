import { describe, expect, it } from "vitest";
import { selectResultAttributes } from "./resultAttributes";

describe("result attribute selection", () => {
  it("keeps the two most useful known values in priority order", () => {
    expect(
      selectResultAttributes({
        cuisine: "italian; pizza",
        outdoor_seating: "yes",
        wheelchair: "limited",
      }),
    ).toEqual([
      { kind: "cuisine", tag: "cuisine", values: ["italian", "pizza"] },
      { kind: "outdoor_seating", tag: "outdoor_seating" },
    ]);
  });

  it("says what a doctor treats and which sports a place offers", () => {
    expect(selectResultAttributes({ "healthcare:speciality": "internal; cardiology" })).toEqual([
      { kind: "speciality", tag: "healthcare:speciality", values: ["internal", "cardiology"] },
    ]);
    expect(selectResultAttributes({ sport: "tennis", wheelchair: "yes" })).toEqual([
      { kind: "sport", tag: "sport", values: ["tennis"] },
      { kind: "wheelchair_yes", tag: "wheelchair" },
    ]);
  });

  it("reads a kind of outdoor seating as outdoor seating", () => {
    expect(selectResultAttributes({ outdoor_seating: "terrace" })).toEqual([
      { kind: "outdoor_seating", tag: "outdoor_seating" },
    ]);
  });

  it("leads with the plugs of a charging station", () => {
    expect(selectResultAttributes({ "socket:type2": "2", wheelchair: "yes" })).toEqual([
      { kind: "plugs", plugs: [{ tags: ["socket:type2"], socket: "type2", count: 2 }] },
      { kind: "wheelchair_yes", tag: "wheelchair" },
    ]);
  });

  it("preserves the distinct limited accessibility meaning", () => {
    expect(selectResultAttributes({ wheelchair: "limited", outdoor_seating: "no" })).toEqual([
      { kind: "wheelchair_limited", tag: "wheelchair" },
    ]);
  });

  it("omits unknown, empty and unrecognized values", () => {
    expect(
      selectResultAttributes({
        cuisine: "unknown; ;",
        outdoor_seating: "unknown",
        wheelchair: "maybe",
      }),
    ).toEqual([]);
    expect(selectResultAttributes(undefined)).toEqual([]);
  });

  it("drops cuisine placeholders while preserving ordinary free-form values", () => {
    expect(
      selectResultAttributes({
        cuisine: "fixme; n/a; none; undefined; null; ?; smoked_fish",
        outdoor_seating: "yes",
      }),
    ).toEqual([
      { kind: "cuisine", tag: "cuisine", values: ["smoked_fish"] },
      { kind: "outdoor_seating", tag: "outdoor_seating" },
    ]);
    expect(selectResultAttributes({ cuisine: "N/A; FixMe; none", wheelchair: "limited" })).toEqual([
      { kind: "wheelchair_limited", tag: "wheelchair" },
    ]);
  });
});
