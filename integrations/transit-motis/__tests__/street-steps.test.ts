import type { StepInstruction } from "@motis-project/motis-client";
import { encodePolyline } from "@openmapx/core";
import { describe, expect, it } from "vitest";
import { streetSteps } from "../street-steps.js";

const METRE_LAT = 1 / 111_195;
const METRE_LNG = METRE_LAT / Math.cos((52 * Math.PI) / 180);

/** Steps along a path of [metres east, metres north] moves, each from where the last one ended. */
function way(...moves: [number, number, Partial<StepInstruction>?][]): StepInstruction[] {
  let [east, north] = [0, 0];
  return moves.map(([dx, dy, step]) => {
    const from: [number, number] = [8 + east * METRE_LNG, 52 + north * METRE_LAT];
    east += dx;
    north += dy;
    const to: [number, number] = [8 + east * METRE_LNG, 52 + north * METRE_LAT];
    return {
      relativeDirection: "CONTINUE",
      distance: Math.hypot(dx, dy),
      fromLevel: 0,
      toLevel: 0,
      polyline: { points: encodePolyline([from, to], 6), precision: 6, length: 2 },
      streetName: "",
      exit: "",
      stayOn: false,
      area: false,
      ...step,
    };
  });
}
const directions = (steps: StepInstruction[], mode: "WALK" | "CAR" = "WALK") =>
  streetSteps({ mode, steps })?.map((step) =>
    [step.instruction, step.streetName, Math.round(step.distanceMeters)].filter(Boolean).join(" "),
  );
const on = (streetName: string) => ({ streetName });

describe("streetSteps", () => {
  it("joins what lies between two turns and reads the turns from the line", () => {
    const steps = way([0, 4], [0, 40], [9, 0], [30, 0], [0, 50], [25, 25], [-5, -40]);
    expect(directions(steps)).toEqual([
      "DEPART 44",
      "RIGHT 39",
      "LEFT 50",
      "SLIGHTLY_RIGHT 35",
      "HARD_RIGHT 40",
    ]);
    expect(streetSteps({ mode: "WALK", steps })?.[0]?.coordinates).toHaveLength(4);
  });

  it("says one turn for a corner made of several pieces and none for a kerb", () => {
    expect(directions(way([0, 50], [2, 3], [3, 2], [50, 0]))).toEqual(["DEPART 54", "RIGHT 54"]);
    expect(directions(way([0, 50], [3, 0], [0, 50]))).toEqual(["DEPART 103"]);
    expect(directions(way([0, 50], [6, 0], [0, -50]))).toEqual(["DEPART 50", "UTURN_RIGHT 56"]);
    expect(directions(way([0, 50], [6, 0], [0, -6], [-60, 0]))).toEqual([
      "DEPART 56",
      "UTURN_RIGHT 66",
    ]);
  });

  it("tells of a new street straight ahead, but not of one that is only crossed", () => {
    const street = way(
      [0, 60, on("Bahnhofstraße")],
      [0, 8, on("Lange Straße")],
      [0, 4],
      [0, 70, on("Bahnhofstraße")],
      [0, 90, on("Marktplatz")],
    );
    expect(directions(street)).toEqual(["DEPART Bahnhofstraße 142", "CONTINUE Marktplatz 90"]);
    expect(directions(way([0, 60], [10, 0], [80, 0, on("Lange Straße")]))).toEqual([
      "DEPART 60",
      "RIGHT Lange Straße 90",
    ]);
  });

  it("keeps stairs and lifts apart, a flight of stairs as one step to its last level", () => {
    const stairs = { relativeDirection: "STAIRS" } as const;
    const steps = way(
      [0, 20],
      [0, 5, { ...stairs, fromLevel: 0, toLevel: 1 }],
      [0, 5, { ...stairs, fromLevel: 1, toLevel: 2 }],
      [0, 10],
      [0, 1, { relativeDirection: "ELEVATOR", fromLevel: 2, toLevel: 0 }],
      [0, 10, { accessRestriction: "private" }],
    );
    expect(directions(steps)).toEqual([
      "DEPART 20",
      "STAIRS 10",
      "CONTINUE 10",
      "ELEVATOR 1",
      "CONTINUE 10",
    ]);
    expect(streetSteps({ mode: "WALK", steps })?.[1]).toMatchObject({ fromLevel: 0, toLevel: 2 });
  });

  it("tells of stairs that lead up and then down again", () => {
    const bridge = way(
      [0, 5, { relativeDirection: "STAIRS", fromLevel: 0, toLevel: 1 }],
      [0, 5, { relativeDirection: "STAIRS", fromLevel: 1, toLevel: 0 }],
    );
    expect(streetSteps({ mode: "WALK", steps: bridge })?.map((step) => step.toLevel)).toEqual([
      1, 0,
    ]);
  });

  it("keeps a direction the planner knows and a step without a line", () => {
    const known = way([0, 40], [0, 40, { relativeDirection: "CIRCLE_CLOCKWISE" }]);
    expect(directions(known, "CAR")).toEqual(["CONTINUE 40", "CIRCLE_CLOCKWISE 40"]);
    const [first, second] = way([0, 40], [40, 0]);
    if (!first || !second) throw new Error("Missing step");
    second.polyline.points = "";
    const joined = streetSteps({ mode: "WALK", steps: [first, second] });
    expect(joined).toHaveLength(1);
    expect(joined?.[0]).toMatchObject({ distanceMeters: 80, coordinates: undefined });
    expect(streetSteps({ mode: "WALK" })).toBeUndefined();
  });
});
