import { describe, expect, it } from "vitest";
import type { LngLat } from "../../types/geometry";
import { cumulativeDistances, distanceAtVertex, positionAt, stepDeadReckon } from "../deadReckon";

// Route running due east along the equator: three vertices ~222 m apart.
const geometry: LngLat[] = [
  [0, 0],
  [0.002, 0],
  [0.004, 0],
];

describe("cumulativeDistances", () => {
  it("accumulates great-circle distance to each vertex", () => {
    const cum = cumulativeDistances(geometry);
    expect(cum[0]).toBe(0);
    expect(cum[1]).toBeCloseTo(222.4, 0);
    expect(cum[2]).toBeCloseTo(444.8, 0);
  });

  it("handles empty, single-vertex, and dense routes with exact parity", () => {
    expect(cumulativeDistances([])).toEqual([0]);
    expect(cumulativeDistances([[13.4, 52.5]])).toEqual([0]);
    const dense: LngLat[] = Array.from({ length: 500 }, (_, i) => [
      13.3 + i * 0.0002,
      52.5 + Math.sin(i * 0.1) * 0.001,
    ]);
    const cum = cumulativeDistances(dense);
    expect(cum).toHaveLength(dense.length);
    expect(cum[0]).toBe(0);
    for (let i = 1; i < cum.length; i++) {
      expect(cum[i]).toBeGreaterThan(cum[i - 1] ?? -1);
    }
  });
});

describe("positionAt", () => {
  const cum = cumulativeDistances(geometry);

  it("interpolates within a segment", () => {
    const { point } = positionAt(geometry, cum, distanceAtVertex(cum, 1) / 2);
    expect(point[0]).toBeCloseTo(0.001, 6);
    expect(point[1]).toBeCloseTo(0, 6);
  });

  it.each([1, -1])("follows the short segment across the date line (direction %i)", (sign) => {
    const crossing: LngLat[] = [
      [sign * 179.95, 0],
      [sign * -179.95, 0.1],
    ];
    const distances = cumulativeDistances(crossing);
    const length = distanceAtVertex(distances, 1);
    const pointAt = (t: number) => positionAt(crossing, distances, t * length).point;
    expect(pointAt(0.25)[0]).toBeCloseTo(sign * 179.975, 6);
    expect(Math.abs(pointAt(0.5)[0])).toBeCloseTo(180, 6);
    expect(pointAt(0.75)[0]).toBeCloseTo(sign * -179.975, 6);
    expect(pointAt(0.75)[1]).toBeCloseTo(0.075, 6);
    expect(pointAt(1)).toEqual(crossing[1]);
  });

  it("reports the travel bearing of the segment (~90° due east)", () => {
    const { bearing } = positionAt(geometry, cum, 100);
    expect(bearing).toBeCloseTo(90, 0);
  });

  it("clamps past the end to the final vertex", () => {
    const { point } = positionAt(geometry, cum, 99999);
    expect(point[0]).toBeCloseTo(0.004, 6);
  });

  it("clamps negative distance to the start", () => {
    const { point } = positionAt(geometry, cum, -50);
    expect(point[0]).toBeCloseTo(0, 6);
  });
});

describe("stepDeadReckon", () => {
  const opts = { tauSeconds: 0.45, maxLeadSeconds: 1.5, routeLengthMeters: 1000 };

  it("eases toward a stationary target without overshooting", () => {
    // ~3 s of 60fps frames (several time constants) converges to the target.
    let displayed = 0;
    for (let i = 0; i < 180; i++) {
      displayed = stepDeadReckon(
        displayed,
        { fixAlongMeters: 100, speedMps: 0, ageSeconds: 0 },
        1 / 60,
        opts,
      );
    }
    expect(displayed).toBeGreaterThan(99);
    expect(displayed).toBeLessThanOrEqual(100);
  });

  it("glides forward between fixes by dead-reckoning at the fix speed", () => {
    // Displayed already at the fix; with speed the target leads forward, so the
    // displayed distance advances even though no new fix has arrived.
    const before = 100;
    const after = stepDeadReckon(
      before,
      { fixAlongMeters: 100, speedMps: 10, ageSeconds: 0.5 },
      1 / 60,
      opts,
    );
    expect(after).toBeGreaterThan(before);
  });

  it("caps how far ahead it predicts", () => {
    // age far beyond maxLeadSeconds must not project past fix + speed*maxLead.
    let displayed = 100;
    for (let i = 0; i < 120; i++) {
      displayed = stepDeadReckon(
        displayed,
        { fixAlongMeters: 100, speedMps: 10, ageSeconds: 10 },
        1 / 60,
        opts,
      );
    }
    // Converges toward 100 + 10 * 1.5 = 115, never beyond.
    expect(displayed).toBeLessThanOrEqual(115 + 1e-6);
    expect(displayed).toBeGreaterThan(114);
  });

  it("eases gently down on deceleration instead of jumping back", () => {
    // Predicted ahead at 130; a slowing fix lands behind at 110. One frame must
    // only nudge back a little, never teleport to the new value.
    const displayed = 130;
    const next = stepDeadReckon(
      displayed,
      { fixAlongMeters: 110, speedMps: 0, ageSeconds: 0 },
      1 / 60,
      opts,
    );
    expect(next).toBeLessThan(displayed);
    expect(next).toBeGreaterThan(125); // moved back < ~5 m in one 60fps frame
  });

  it("slows rather than steps back for a small correction while moving", () => {
    // Ahead of a late fix by 5 m at 14 m/s: the puck neither bounces back nor
    // stops, it drives on more slowly while the projection catches up.
    const dt = 1 / 60;
    const next = stepDeadReckon(
      120,
      { fixAlongMeters: 115, speedMps: 14, ageSeconds: 0 },
      dt,
      opts,
    );
    expect(next).toBeGreaterThan(120);
    expect(next).toBeLessThan(120 + 14 * dt);
  });

  it("keeps rolling after a forward jump at walking pace instead of freezing", () => {
    // A fix 8 m ahead of the car (multipath) at 3 m/s left the puck ahead.
    // Fixes keep coming each second; the puck must move every frame, never
    // back, and meet the car again within a few seconds.
    const dt = 1 / 60;
    let displayed = 108;
    let fixAlong = 100;
    let prev = displayed;
    for (let frame = 0; frame < 6 * 60; frame++) {
      if (frame > 0 && frame % 60 === 0) fixAlong += 3;
      displayed = stepDeadReckon(
        displayed,
        { fixAlongMeters: fixAlong, speedMps: 3, ageSeconds: (frame % 60) * dt },
        dt,
        opts,
      );
      expect(displayed).toBeGreaterThan(prev);
      prev = displayed;
    }
    expect(displayed - (fixAlong + 3 * 1)).toBeLessThan(1);
  });

  it("corrects a gap of more than three seconds of travel", () => {
    // 11 m ahead at 3 m/s would take the car almost four seconds to reach.
    const next = stepDeadReckon(
      111,
      { fixAlongMeters: 100, speedMps: 3, ageSeconds: 0 },
      1 / 60,
      opts,
    );
    expect(next).toBeLessThan(111);
  });

  it("waits where the prediction stops when no fix comes", () => {
    // The last fix is older than the lead cap, so the projection has stopped:
    // nothing will catch the puck up, and it must not drive on alone.
    const next = stepDeadReckon(
      115,
      { fixAlongMeters: 100, speedMps: 8, ageSeconds: 5 },
      1 / 60,
      opts,
    );
    expect(next).toBe(115);
  });

  it("still corrects a large backward gap while moving", () => {
    const next = stepDeadReckon(
      160,
      { fixAlongMeters: 115, speedMps: 14, ageSeconds: 0 },
      1 / 60,
      opts,
    );
    expect(next).toBeLessThan(160);
  });

  it("clamps to the route length", () => {
    const next = stepDeadReckon(
      995,
      { fixAlongMeters: 2000, speedMps: 50, ageSeconds: 5 },
      1,
      opts,
    );
    expect(next).toBeLessThanOrEqual(1000);
  });
});
