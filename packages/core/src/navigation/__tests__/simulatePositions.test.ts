import { assert, describe, expect, it } from "vitest";
import { simulatePositions } from "../simulatePositions";
import type { FixInput } from "../types";

const geometry: [number, number][] = [
  [0, 0],
  [0.001, 0],
  [0.002, 0],
];

/** The first two fixes and the last one, failing the test when fewer were emitted. */
function edges(fixes: FixInput[]): { first: FixInput; second: FixInput; last: FixInput } {
  const [first, second] = fixes;
  const last = fixes.at(-1);
  assert.isDefined(first);
  assert.isDefined(second);
  assert.isDefined(last);
  return { first, second, last };
}

describe("simulatePositions", () => {
  it("emits fixes from start to end with increasing timestamps", () => {
    const fixes = simulatePositions(geometry, { stepMeters: 20, startMs: 1000, intervalMs: 1000 });
    expect(fixes.length).toBeGreaterThan(2);
    const { first, second, last } = edges(fixes);
    expect(first.coords[0]).toBeCloseTo(0, 5);
    expect(last.coords[0]).toBeCloseTo(0.002, 4);
    expect(second.timestampMs - first.timestampMs).toBe(1000);
  });

  it("can inject lateral offset to simulate going off-route", () => {
    const fixes = simulatePositions(geometry, { stepMeters: 20, offsetMeters: 100 });
    expect(Math.abs(edges(fixes).second.coords[1])).toBeGreaterThan(0); // pushed off the line
  });

  it("keeps intermediate fixes close to the date line on a westbound crossing", () => {
    const fixes = simulatePositions(
      [
        [-179.999, 0],
        [179.999, 0],
      ],
      { stepMeters: 100 },
    );
    expect(fixes).toHaveLength(4);
    expect(fixes[1]?.coords[0]).toBeCloseTo(-179.999898, 6);
    expect(fixes[2]?.coords[0]).toBeCloseTo(179.999203, 6);
    expect(fixes.at(-1)?.coords).toEqual([179.999, 0]);
  });

  it("offsets perpendicular to travel — east of a northbound route, not along it", () => {
    const north: [number, number][] = [
      [0, 0],
      [0, 0.01],
    ];
    const base = edges(simulatePositions(north, { stepMeters: 2000 })).first;
    const off = edges(simulatePositions(north, { stepMeters: 2000, offsetMeters: 50 })).first;
    // Latitude (the along-route axis here) stays put — the offset is not applied
    // along the direction of travel...
    expect(off.coords[1]).toBeCloseTo(base.coords[1], 6);
    // ...it shifts ~50 m east instead. 50 m ≈ 0.000449° of longitude at the equator.
    expect(off.coords[0] - base.coords[0]).toBeCloseTo(50 / 111_319.49, 5);
  });

  it("populates a realistic heading and speed on each fix", () => {
    const fixes = simulatePositions(geometry, { stepMeters: 20, intervalMs: 1000 });
    // Route runs due east → heading ~90°; speed = 20 m per 1 s = 20 m/s.
    expect(fixes[0]?.heading).toBeCloseTo(90, 0);
    expect(fixes[0]?.speed).toBeCloseTo(20, 5);
  });

  it("pins speed and derives spacing when speedMps is given", () => {
    const fixes = simulatePositions(geometry, { speedMps: 10, intervalMs: 1000 });
    // 10 m/s for 1 s → ~10 m steps; every fix reports 10 m/s.
    expect(fixes.every((f) => f.speed === 10)).toBe(true);
    const { first, second } = edges(fixes);
    expect(haversineish(first.coords, second.coords)).toBeGreaterThan(8);
    expect(haversineish(first.coords, second.coords)).toBeLessThan(12);
  });
});

/** Rough metre distance between two close lng/lat points (equirectangular). */
function haversineish(a: [number, number], b: [number, number]): number {
  const mPerDeg = 111_320;
  const dx = (b[0] - a[0]) * mPerDeg * Math.cos((a[1] * Math.PI) / 180);
  const dy = (b[1] - a[1]) * mPerDeg;
  return Math.sqrt(dx * dx + dy * dy);
}
