import { expect, it } from "vitest";
import { routeLine } from "./routeLine";
import { roadGeometry } from "./testing/straightRoad";

it("measures the line of a route once, and another line by itself", () => {
  const geometry = roadGeometry(0, 1_000);
  const line = routeLine(geometry);
  expect(line.lengthMeters).toBeCloseTo(1_000, 0);
  expect(line.cumulative).toHaveLength(geometry.length);
  expect(routeLine(geometry)).toBe(line);

  const longer = routeLine(roadGeometry(0, 2_000));
  expect(longer.lengthMeters).toBeCloseTo(2_000, 0);
  expect(longer.fingerprint).not.toBe(line.fingerprint);
});
