import { assert, describe, expect, it } from "vitest";
import { planIsochroneLattice } from "./lattice.js";
import { traceContourRings } from "./marching-squares.js";

const LATTICE = planIsochroneLattice({
  bbox: [13.3, 52.45, 13.5, 52.55],
  maxSamples: 400,
  minSpacingMetres: 10,
});

/** Build a field from a function of lattice column/row. */
function field(fn: (column: number, row: number) => number | null): (number | null)[] {
  const values: (number | null)[] = [];
  for (let row = 0; row < LATTICE.ny; row += 1) {
    for (let column = 0; column < LATTICE.nx; column += 1) values.push(fn(column, row));
  }
  return values;
}

function ringArea(ring: [number, number][]): number {
  let sum = 0;
  let previous: [number, number] | undefined;
  for (const point of ring) {
    if (previous) sum += previous[0] * point[1] - point[0] * previous[1];
    previous = point;
  }
  return sum / 2;
}

function onlyRing<T>(rings: T[]): T {
  expect(rings).toHaveLength(1);
  const [ring] = rings;
  assert.isDefined(ring);
  return ring;
}

function expectClosed(ring: unknown[]): void {
  assert.isAtLeast(ring.length, 4);
  expect(ring[0]).toEqual(ring.at(-1));
}

const centreColumn = (LATTICE.nx - 1) / 2;
const centreRow = (LATTICE.ny - 1) / 2;
const radial = () =>
  field((column, row) => Math.hypot(column - centreColumn, row - centreRow) * 100);

describe("traceContourRings", () => {
  it("returns no rings when every value is above the threshold", () => {
    expect(
      traceContourRings(
        field(() => 9_000),
        LATTICE,
        600,
      ),
    ).toEqual([]);
  });

  it("encloses the whole sampled area when every value is below the threshold", () => {
    // The virtual unreachable border means a fully-reachable field yields a
    // ring around the sampled area rather than nothing at all.
    const rings = traceContourRings(
      field(() => 60),
      LATTICE,
      600,
    );
    expectClosed(onlyRing(rings));
  });

  it("closes a contour that runs off the sampled edge instead of discarding it", () => {
    // The reachable strip touches the west edge. Without the virtual border
    // this chain would stay open and the whole polygon would be dropped.
    const rings = traceContourRings(
      field((column) => (column < 2 ? 100 : null)),
      LATTICE,
      600,
    );
    expectClosed(onlyRing(rings));
  });

  it("traces a closed ring around a central reachable disc", () => {
    const ring = onlyRing(traceContourRings(radial(), LATTICE, 300));
    expectClosed(ring);
    expect(ring.length).toBeGreaterThan(8);
  });

  it("grows the ring monotonically with the threshold, which is what makes contours nest", () => {
    const small = Math.abs(ringArea(onlyRing(traceContourRings(radial(), LATTICE, 200))));
    const large = Math.abs(ringArea(onlyRing(traceContourRings(radial(), LATTICE, 400))));
    expect(large).toBeGreaterThan(small);
  });

  it("places the crossing at the edge midpoint when one endpoint is unreachable", () => {
    const rings = traceContourRings(
      field((column) => (column === 0 ? 100 : null)),
      LATTICE,
      600,
    );
    expect(rings.length).toBeGreaterThanOrEqual(1);
    const midpointX = LATTICE.originX + 0.5 * LATTICE.spacing;
    const crossingXs = rings
      .flat()
      .map(([x]) => x)
      .filter((x) => x > LATTICE.originX);
    expect(Math.max(...crossingXs)).toBeCloseTo(midpointX, 6);
  });

  it("does not interpolate toward an unreachable value", () => {
    // If null were coerced to a large finite number, the crossing would sit very
    // close to the reachable corner rather than at the midpoint.
    const rings = traceContourRings(
      field((column) => (column === 0 ? 599 : null)),
      LATTICE,
      600,
    );
    const midpointX = LATTICE.originX + 0.5 * LATTICE.spacing;
    const crossingXs = rings
      .flat()
      .map(([x]) => x)
      .filter((x) => x > LATTICE.originX);
    expect(Math.max(...crossingXs)).toBeCloseTo(midpointX, 6);
  });

  it("interpolates proportionally between two reachable corners", () => {
    // 300 s and 1500 s, contoured at 600 s, crosses one quarter along the edge.
    const rings = traceContourRings(
      field((column) => (column === 0 ? 300 : 1500)),
      LATTICE,
      600,
    );
    const crossingX = LATTICE.originX + 0.25 * LATTICE.spacing;
    const crossingXs = rings
      .flat()
      .map(([x]) => x)
      .filter((x) => x > LATTICE.originX);
    expect(Math.max(...crossingXs)).toBeCloseTo(crossingX, 6);
  });

  it("separates an ambiguous saddle when any corner is unreachable", () => {
    const rings = traceContourRings(
      field((column, row) => {
        if (column === 0 && row === 0) return 100;
        if (column === 1 && row === 1) return 100;
        if (column === 1 && row === 0) return null;
        return 601;
      }),
      LATTICE,
      600,
    );
    expect(rings).toHaveLength(2);
  });

  it("rejects a field whose length does not match the lattice", () => {
    expect(() => traceContourRings([1, 2, 3], LATTICE, 600)).toThrow(/lattice/i);
  });

  it("joins a reachable saddle when the corner mean is within the threshold", () => {
    const rings = traceContourRings(
      field((column, row) => {
        if (column === 2 && row === 2) return 100;
        if (column === 3 && row === 3) return 100;
        if (column === 3 && row === 2) return 700;
        if (column === 2 && row === 3) return 700;
        return 900;
      }),
      LATTICE,
      600,
    );
    // Mean is (100 + 100 + 700 + 700) / 4 = 400 <= 600, so the saddle joins into one ring.
    expect(rings).toHaveLength(1);
    expectClosed(onlyRing(rings));
  });

  it("traces closed rings across complex multi-modal fields with barriers and holes", () => {
    const largeLattice = planIsochroneLattice({
      bbox: [13.25, 52.42, 13.55, 52.58],
      maxSamples: 3600,
      minSpacingMetres: 10,
    });
    const values: (number | null)[] = [];
    const cx = (largeLattice.nx - 1) / 2;
    const cy = (largeLattice.ny - 1) / 2;
    for (let row = 0; row < largeLattice.ny; row += 1) {
      for (let col = 0; col < largeLattice.nx; col += 1) {
        if (col === Math.floor(largeLattice.nx * 0.6) && row > 5 && row < largeLattice.ny - 5) {
          values.push(null);
          continue;
        }
        const radialVal = Math.hypot(col - cx, row - cy) * 35;
        const ripple = Math.sin(col * 0.35) * Math.cos(row * 0.3) * 140;
        const hole = Math.hypot(col - cx * 0.6, row - cy * 0.6) < 4 ? 1200 : 0;
        values.push(Math.max(0, radialVal + ripple + hole));
      }
    }
    for (const threshold of [250, 500, 800]) {
      const rings = traceContourRings(values, largeLattice, threshold);
      expect(rings.length).toBeGreaterThan(0);
      for (const ring of rings) {
        expectClosed(ring);
      }
    }
  });
});
