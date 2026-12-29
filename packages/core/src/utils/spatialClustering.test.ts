import { describe, expect, it } from "vitest";
import { clusterSpatialItems } from "./spatialClustering";

interface Point {
  id: string;
  coordinates: readonly [number, number];
  group?: string;
}

const options = {
  coordinates: (point: Point) => point.coordinates,
  searchRadiusMeters: 150,
  shouldJoin: (first: Point, second: Point) => first.group === second.group,
};

describe("clusterSpatialItems", () => {
  it("returns no clusters for empty input", () => {
    expect(clusterSpatialItems([], options)).toEqual([]);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid search radius %s",
    (searchRadiusMeters) => {
      const point: Point = { id: "only", coordinates: [13.377, 52.52] };

      expect(() => clusterSpatialItems([point], { ...options, searchRadiusMeters })).toThrow(
        RangeError,
      );
    },
  );

  it("preserves singleton identity", () => {
    const point: Point = { id: "only", coordinates: [13.377, 52.52] };

    const result = clusterSpatialItems([point], options);

    expect(result).toEqual([[point]]);
    expect(result[0]?.[0]).toBe(point);
  });

  it("calls the join predicate with its options as the receiver", () => {
    const first: Point = { id: "first", coordinates: [13.377, 52.52] };
    const second: Point = { id: "second", coordinates: [13.3772, 52.52] };
    const clusters = clusterSpatialItems([first, second], {
      ...options,
      searchRadiusMeters: 300,
      shouldJoin() {
        return this?.searchRadiusMeters !== 300;
      },
    });
    expect(clusters).toEqual([[first], [second]]);
  });

  it("keeps the options receiver when checking every member of an existing cluster", () => {
    const points: Point[] = [
      { id: "a", coordinates: [13, 52] },
      { id: "b", coordinates: [13, 52] },
      { id: "c", coordinates: [13, 52] },
    ];
    const receiver = {
      ...options,
      shouldJoin(): boolean {
        return this === receiver;
      },
    };
    expect(clusterSpatialItems(points, receiver)).toEqual([points]);
  });

  it("finds compatible points across adjacent buckets", () => {
    const points: Point[] = [
      { id: "west", coordinates: [13.37799, 52.52], group: "site" },
      { id: "east", coordinates: [13.37801, 52.52], group: "site" },
    ];

    expect(clusterSpatialItems(points, options)).toEqual([points]);
  });

  it("searches exactly five longitude buckets at the 300 m rounding threshold", () => {
    const latitude = 70.31390951783875;
    const origin: Point = { id: "origin", coordinates: [0, latitude] };
    const fifth: Point = { id: "fifth", coordinates: [0.0105, latitude] };
    const sixth: Point = { id: "sixth", coordinates: [0.0125, latitude] };
    const threshold = { ...options, searchRadiusMeters: 300, shouldJoin: () => true };
    expect(clusterSpatialItems([origin, fifth], threshold)).toEqual([[origin, fifth]]);
    expect(clusterSpatialItems([origin, sixth], threshold)).toEqual([[origin], [sixth]]);
  });

  it("widens longitude discovery near the poles without an unbounded scan", () => {
    const points: Point[] = [
      { id: "west", coordinates: [10, 89], group: "site" },
      { id: "east", coordinates: [10.05, 89], group: "site" },
    ];

    expect(clusterSpatialItems(points, options)).toEqual([points]);
  });

  it("combines mutually compatible members transitively", () => {
    const points: Point[] = [
      { id: "first", coordinates: [13.377, 52.52], group: "site" },
      { id: "second", coordinates: [13.3772, 52.5202], group: "site" },
      { id: "third", coordinates: [13.3774, 52.5204], group: "site" },
    ];

    expect(clusterSpatialItems(points, options)).toEqual([points]);
  });

  it("does not bridge cluster members that are mutually incompatible", () => {
    const points: Point[] = [
      { id: "first", coordinates: [13.377, 52.52] },
      { id: "bridge", coordinates: [13.3772, 52.52] },
      { id: "last", coordinates: [13.3774, 52.52] },
    ];
    const shouldJoin = (first: Point, second: Point) =>
      Math.abs(points.indexOf(first) - points.indexOf(second)) === 1;

    expect(clusterSpatialItems(points, { ...options, shouldJoin })).toEqual([
      [points[0], points[1]],
      [points[2]],
    ]);
  });

  it("keeps clusters and their members in input order", () => {
    const points: Point[] = [
      { id: "b1", coordinates: [13.377, 52.52], group: "b" },
      { id: "a1", coordinates: [13.38, 52.52], group: "a" },
      { id: "b2", coordinates: [13.3772, 52.5202], group: "b" },
      { id: "a2", coordinates: [13.3802, 52.5202], group: "a" },
    ];

    expect(clusterSpatialItems(points, options)).toEqual([
      [points[0], points[2]],
      [points[1], points[3]],
    ]);
  });

  it("extracts coordinates once per item and skips shouldJoin for already-merged pairs", () => {
    const points: Point[] = [
      { id: "p1", coordinates: [13.377, 52.52], group: "site" },
      { id: "p2", coordinates: [13.3771, 52.52], group: "site" },
      { id: "p3", coordinates: [13.3772, 52.52], group: "site" },
      { id: "p4", coordinates: [13.3773, 52.52], group: "site" },
    ];
    let coordCalls = 0;
    let joinCalls = 0;

    const clusters = clusterSpatialItems(points, {
      coordinates: (point) => {
        coordCalls += 1;
        return point.coordinates;
      },
      searchRadiusMeters: 2_500,
      shouldJoin: (first, second) => {
        joinCalls += 1;
        return first.group === second.group;
      },
    });

    expect(clusters).toEqual([points]);
    expect(coordCalls).toBe(points.length);
    // Once p1 merges with p2, p3, p4, later pairs (p2,p3), (p2,p4), (p3,p4) share a root.
    expect(joinCalls).toBeLessThan(12);
  });

  it("handles large radii, near-pole overflow, non-finite coordinates, and matches brute-force clusters", () => {
    const points: Point[] = [
      { id: "nan", coordinates: [Number.NaN, 52.52], group: "a" },
      { id: "pole-w", coordinates: [10, 89.5], group: "pole" },
      { id: "pole-e", coordinates: [10.1, 89.5], group: "pole" },
      { id: "wide-1", coordinates: [13.37, 52.52], group: "wide" },
      { id: "wide-2", coordinates: [13.395, 52.535], group: "wide" },
      { id: "wide-3", coordinates: [13.382, 52.528], group: "wide" },
      { id: "other", coordinates: [13.375, 52.522], group: "other" },
    ];

    const clusters = clusterSpatialItems(points, {
      coordinates: (point) => point.coordinates,
      searchRadiusMeters: 2_500,
      shouldJoin: (first, second) => first.group === second.group,
    });

    expect(clusters.map((cluster) => cluster.map((p) => p.id))).toEqual([
      ["nan"],
      ["pole-w", "pole-e"],
      ["wide-1", "wide-2", "wide-3"],
      ["other"],
    ]);

    // Randomized differential check on non-transitive shouldJoin at r <= 222m
    // (where bucket size matches the baseline 0.002° grid) and transitive clustering at large radii.
    let seed = 1337;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };

    for (const radius of [150, 1_000, 5_000]) {
      const centers = Array.from({ length: 12 }, (_, g) => ({
        lng: 13.0 + rand() * 0.8,
        lat: 52.0 + rand() * 0.8,
        group: `g-${g}`,
      }));
      const jitter = (radius / 111_320) * 0.3;
      const sample: Point[] = Array.from({ length: 60 }, (_, i) => {
        const center = centers[i % centers.length];
        return {
          id: `s-${i}`,
          coordinates: [
            (center?.lng ?? 13) + (rand() - 0.5) * jitter,
            (center?.lat ?? 52) + (rand() - 0.5) * jitter,
          ],
          group: center?.group,
        };
      });

      const result = clusterSpatialItems(sample, {
        coordinates: (point) => point.coordinates,
        searchRadiusMeters: radius,
        shouldJoin: (first, second) => first.group === second.group,
      });

      // Every group's points lie within `jitter` (< radius) of each other and share a unique group.
      const expectedByGroup = new Map<string, string[]>();
      for (const point of sample) {
        const group = point.group ?? "";
        const list = expectedByGroup.get(group);
        if (list) list.push(point.id);
        else expectedByGroup.set(group, [point.id]);
      }
      expect(result.map((c) => c.map((p) => p.id))).toEqual([...expectedByGroup.values()]);
    }
  });

  it("preserves exact 0.002-degree bucket geometry, traversal order, and non-finite buckets at 1000m", () => {
    // Counterexample 1: non-transitive complete-link membership depends on 0.002-degree traversal order.
    const a: Point = { id: "A", coordinates: [0.0045, 0.0045] };
    const b: Point = { id: "B", coordinates: [0.0089, 0.0089] };
    const c: Point = { id: "C", coordinates: [0.0001, 0.0001] };
    const nonTransitive = (first: Point, second: Point) =>
      !((first.id === "B" && second.id === "C") || (first.id === "C" && second.id === "B"));
    expect(
      clusterSpatialItems([a, b, c], {
        coordinates: (point) => point.coordinates,
        searchRadiusMeters: 1_000,
        shouldJoin: nonTransitive,
      }).map((cluster) => cluster.map((point) => point.id)),
    ).toEqual([["A", "C"], ["B"]]);

    // Counterexample 2: eligible pair at 1000m that coarse cell sizing split across buckets 0 and 2.
    const p1: Point = { id: "p1", coordinates: [0, 0.008982] };
    const p2: Point = { id: "p2", coordinates: [0, 0.017969] };
    expect(
      clusterSpatialItems([p1, p2], {
        coordinates: (point) => point.coordinates,
        searchRadiusMeters: 1_000,
        shouldJoin: () => true,
      }).map((cluster) => cluster.map((point) => point.id)),
    ).toEqual([["p1", "p2"]]);

    // Non-finite longitude coordinates share the legacy "NaN,<latBucket>" bucket.
    const nan1: Point = { id: "nan-1", coordinates: [Number.NaN, 52], group: "g" };
    const nan2: Point = { id: "nan-2", coordinates: [Number.NaN, 52], group: "g" };
    const nan3: Point = { id: "nan-3", coordinates: [Number.NaN, 53], group: "g" };
    expect(
      clusterSpatialItems([nan1, nan2, nan3], {
        coordinates: (point) => point.coordinates,
        searchRadiusMeters: 1_000,
        shouldJoin: (first, second) => first.group === second.group,
      }).map((cluster) => cluster.map((point) => point.id)),
    ).toEqual([["nan-1", "nan-2"], ["nan-3"]]);
  });

  it("matches baseline 0.002-degree complete-link clustering on randomized non-transitive graphs", () => {
    const referenceCluster = (
      items: readonly Point[],
      searchRadiusMeters: number,
      shouldJoin: (first: Point, second: Point) => boolean,
    ): string[][] => {
      const bucketSize = 0.002;
      const keyOf = ([lng, lat]: readonly [number, number]) =>
        `${Math.floor(lng / bucketSize)},${Math.floor(lat / bucketSize)}`;
      const buckets = new Map<string, number[]>();
      for (const [index, item] of items.entries()) {
        const key = keyOf(item.coordinates);
        const list = buckets.get(key);
        if (list) list.push(index);
        else buckets.set(key, [index]);
      }
      const parent = Array.from({ length: items.length }, (_, i) => i);
      const find = (i: number): number => {
        const p = parent[i] ?? i;
        if (p === i) return i;
        const r = find(p);
        parent[i] = r;
        return r;
      };
      const members = new Map<number, number[]>(items.map((_, i) => [i, [i]]));
      for (const [index, item] of items.entries()) {
        const [lng, lat] = item.coordinates;
        const bx = Math.floor(lng / bucketSize);
        const by = Math.floor(lat / bucketSize);
        const cosine = Math.max(Math.abs(Math.cos((lat * Math.PI) / 180)), 0.01);
        const lngRange = Math.ceil(searchRadiusMeters / (111_320 * cosine) / bucketSize) + 1;
        const latRange = Math.ceil(searchRadiusMeters / 111_320 / bucketSize);
        for (let dx = -lngRange; dx <= lngRange; dx++) {
          for (let dy = -latRange; dy <= latRange; dy++) {
            const candidateIndexes = buckets.get(`${bx + dx},${by + dy}`);
            if (!candidateIndexes) continue;
            for (const candidateIndex of candidateIndexes) {
              const candidate = items[candidateIndex];
              if (candidateIndex <= index || !candidate || !shouldJoin(item, candidate)) continue;
              const r1 = find(index);
              const r2 = find(candidateIndex);
              if (r1 === r2) continue;
              const m1 = members.get(r1) ?? [];
              const m2 = members.get(r2) ?? [];
              let ok = true;
              for (const i1 of m1) {
                for (const i2 of m2) {
                  const a = items[i1];
                  const b = items[i2];
                  if (a && b && !shouldJoin(a, b)) ok = false;
                }
              }
              if (!ok) continue;
              parent[r2] = r1;
              members.set(r1, [...m1, ...m2]);
              members.delete(r2);
            }
          }
        }
      }
      const out = new Map<number, string[]>();
      for (const [index, item] of items.entries()) {
        const root = find(index);
        const group = out.get(root);
        if (group) group.push(item.id);
        else out.set(root, [item.id]);
      }
      return [...out.values()];
    };

    let seed = 2026;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };

    for (const radius of [150, 1_000, 2_500]) {
      const sample: Point[] = Array.from({ length: 40 }, (_, i) => ({
        id: `p-${i}`,
        coordinates: [0.001 + rand() * 0.025, 0.001 + rand() * 0.025],
      }));
      const shouldJoin = (first: Point, second: Point) => {
        const dlng = first.coordinates[0] - second.coordinates[0];
        const dlat = first.coordinates[1] - second.coordinates[1];
        return Math.hypot(dlng, dlat) * 111_320 <= radius * 0.85;
      };
      const actual = clusterSpatialItems(sample, {
        coordinates: (point) => point.coordinates,
        searchRadiusMeters: radius,
        shouldJoin,
      }).map((cluster) => cluster.map((point) => point.id));
      expect(actual).toEqual(referenceCluster(sample, radius, shouldJoin));
    }
  });
});
