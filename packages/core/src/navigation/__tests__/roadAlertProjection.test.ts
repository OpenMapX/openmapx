import { describe, expect, it } from "vitest";
import type { RawRoadAlert, RoadAlertRoad } from "../../api/roadAlerts";
import type { LngLat } from "../../types/geometry";
import { cumulativeDistances, distanceAtVertex } from "../deadReckon";
import { projectRoadAlertsOntoRoute } from "../roadAlertProjection";

const BASE_LAT = 51.23;
const BASE_LNG = 6.62;
// Metres per degree on the sphere `cumulativeDistances` measures on.
const M_PER_DEG_LAT = (6_371_000 * Math.PI) / 180;
const M_PER_DEG_LNG = Math.cos((BASE_LAT * Math.PI) / 180) * M_PER_DEG_LAT;

/** A position `x` metres east and `y` metres north of the test origin. */
function at(x: number, y: number): LngLat {
  return [BASE_LNG + x / M_PER_DEG_LNG, BASE_LAT + y / M_PER_DEG_LAT];
}

function line(...points: [number, number][]): LngLat[] {
  return points.map(([x, y]) => at(x, y));
}

function road(
  points: [number, number][],
  anchorIndex: number,
  overrides: Partial<RoadAlertRoad> = {},
): RoadAlertRoad {
  return {
    wayId: 1,
    line: line(...points),
    anchorIndex,
    forward: true,
    backward: true,
    ...overrides,
  };
}

function alert(roads: RoadAlertRoad[], overrides: Partial<RawRoadAlert> = {}): RawRoadAlert {
  const anchor = roads[0]?.line[roads[0].anchorIndex] ?? at(0, 0);
  return { id: "stop:1", type: "stop", lng: anchor[0], lat: anchor[1], roads, ...overrides };
}

function project(alerts: RawRoadAlert[], geometry: LngLat[]) {
  const cum = cumulativeDistances(geometry);
  return projectRoadAlertsOntoRoute(alerts, geometry, cum, {
    fromMeters: 0,
    toMeters: distanceAtVertex(cum, cum.length - 1),
  });
}

it("leaves out an alert of a type it does not know", () => {
  const route = line([0, -200], [0, 0], [0, 200]);
  const onRoute = road(
    [
      [0, -100],
      [0, 0],
      [0, 100],
    ],
    1,
  );
  expect(project([alert([onRoute])], route)).toHaveLength(1);
  expect(project([alert([onRoute], { type: "falling_rocks" as never })], route)).toEqual([]);
});

// A north–south priority road through a junction at (0, 0), as at
// Maubisstraße × Grünstraße: the route drives it northbound.
const PRIORITY_ROUTE = line([0, -200], [0, -50], [0, 0], [0, 50], [0, 200]);
// The side street leaves the junction eastward; its stop sign stands 7 m in,
// for traffic heading back west to the junction (against its digitisation).
const SIDE_STREET_STOP = road(
  [
    [0, 0],
    [7, 0],
    [42, 0],
  ],
  1,
  { forward: false, backward: true },
);

describe("projectRoadAlertsOntoRoute", () => {
  it("does not attach a side street's stop sign to the priority road", () => {
    expect(project([alert([SIDE_STREET_STOP])], PRIORITY_ROUTE)).toEqual([]);
  });

  it("attaches it to a route arriving along the side street toward the junction", () => {
    const route = line([150, 0], [42, 0], [7, 0], [0, 0], [0, 100]);
    const [projected] = project([alert([SIDE_STREET_STOP])], route);
    expect(projected).toMatchObject({ id: "stop:1", type: "stop" });
    expect(projected?.alongMeters).toBeCloseTo(143, 0);
  });

  it("does not attach it to a route leaving the junction along the side street", () => {
    const route = line([0, -100], [0, 0], [7, 0], [42, 0], [150, 0]);
    expect(project([alert([SIDE_STREET_STOP])], route)).toEqual([]);
  });

  it("rejects a slip road merging at a shallow angle", () => {
    // The slip road joins the main road 20 m ahead at 15°; its stop sign sits
    // 2.5 m from the main road, inside a naive distance corridor.
    const t = Math.tan((15 * Math.PI) / 180);
    const slip = road(
      [
        [-40 * t, -60],
        [-9.3, -35],
        [-2.5 * 1, -9.3],
        [0, 0],
      ],
      2,
      { forward: true, backward: false },
    );
    const route = line([0, -200], [0, 0], [0, 200]);
    expect(project([alert([slip])], route)).toEqual([]);
  });

  it("rejects a side street's stop sign standing within the tolerance of the route", () => {
    // Mapped 2 m into the side street: close enough to pass the position
    // check, so only the road behind it can tell the route never drives it.
    const close = road(
      [
        [0, 0],
        [2, 0],
        [40, 0],
      ],
      1,
      { forward: false, backward: true },
    );
    expect(project([alert([close])], PRIORITY_ROUTE)).toEqual([]);
  });

  it("rejects a road merging at 8°", () => {
    const t = Math.tan((8 * Math.PI) / 180);
    const merge = road(
      [
        [-40 * t, -40],
        [-1, -1 / t],
        [0, 0],
      ],
      1,
      { forward: true, backward: false },
    );
    expect(project([alert([merge])], line([0, -200], [0, 200]))).toEqual([]);
  });

  it("rejects a hazard on a parallel road 8 m away, accepts it on that road", () => {
    const bump = alert(
      [
        road(
          [
            [8, -40],
            [8, 0],
            [8, 40],
          ],
          1,
        ),
      ],
      { id: "traffic_calming:2", type: "traffic_calming" },
    );
    expect(project([bump], line([0, -200], [0, 200]))).toEqual([]);
    expect(project([bump], line([8, -200], [8, 200]))).toHaveLength(1);
  });

  it("rejects a hazard on a road the route crosses over", () => {
    const below = road(
      [
        [-40, 0],
        [0, 0],
        [40, 0],
      ],
      1,
    );
    expect(project([alert([below])], line([0, -200], [0, 200]))).toEqual([]);
  });

  it("judges each pass of an out-and-back route on its own direction", () => {
    const route = line([0, -100], [0, 100], [0, -100]);
    const street = (forward: boolean, backward: boolean) =>
      road(
        [
          [0, -40],
          [0, 0],
          [0, 40],
        ],
        1,
        { forward, backward },
      );
    // Northbound is the way's forward direction: only the outbound pass.
    const northbound = project([alert([street(true, false)])], route);
    expect(northbound.map((a) => [a.id, Math.round(a.alongMeters)])).toEqual([["stop:1", 100]]);
    const southbound = project([alert([street(false, true)])], route);
    expect(southbound.map((a) => [a.id, Math.round(a.alongMeters)])).toEqual([["stop:1", 300]]);
    const both = project([alert([street(true, true)])], route);
    expect(both.map((a) => [a.id, Math.round(a.alongMeters)])).toEqual([
      ["stop:1", 100],
      ["stop:1#1", 300],
    ]);
  });

  it("attaches a hazard just ahead of the route start", () => {
    const route = line([0, -3], [0, 100]);
    const street = road(
      [
        [0, -40],
        [0, 0],
        [0, 40],
      ],
      1,
    );
    const [projected] = project([alert([street])], route);
    expect(projected?.alongMeters).toBeCloseTo(3, 0);
  });

  it("survives duplicate route vertices", () => {
    const route = line([0, -200], [0, -50], [0, -50], [0, 200]);
    const street = road(
      [
        [0, -40],
        [0, 0],
        [0, 40],
      ],
      1,
    );
    const projected = project([alert([street])], route);
    expect(projected).toHaveLength(1);
    expect(Number.isFinite(projected[0]?.alongMeters)).toBe(true);
  });

  it("ignores an alert without roads and alerts outside the window", () => {
    expect(project([alert([])], PRIORITY_ROUTE)).toEqual([]);
    const street = road(
      [
        [0, 60],
        [0, 100],
        [0, 140],
      ],
      1,
    );
    const cum = cumulativeDistances(PRIORITY_ROUTE);
    expect(
      projectRoadAlertsOntoRoute([alert([street])], PRIORITY_ROUTE, cum, {
        fromMeters: 0,
        toMeters: 150,
      }),
    ).toEqual([]);
  });

  it("carries a speed camera's limit", () => {
    const camera = alert(
      [
        road(
          [
            [0, -40],
            [0, 0],
            [0, 40],
          ],
          1,
        ),
      ],
      { id: "speed_camera:3", type: "speed_camera", speedLimitKmh: 50 },
    );
    expect(project([camera], PRIORITY_ROUTE)).toEqual([
      expect.objectContaining({ id: "speed_camera:3", speedLimitKmh: 50 }),
    ]);
  });

  it("matches naive brute-force projection across randomized, loop, high-latitude, polar, and antimeridian routes", () => {
    const METERS_PER_DEGREE_LAT = 110_574;
    const METERS_PER_DEGREE_LNG_EQUATOR = 111_320;
    const ROAD_ALERT_ON_ROUTE_M = 3;
    const APPROACH_SAMPLES_M = [5, 15, 30] as const;
    const MIN_APPROACH_M = 2;
    const SAME_PASS_M = 10;

    const haversine = (a: LngLat, b: LngLat): number => {
      const toRad = Math.PI / 180;
      const dLat = (b[1] - a[1]) * toRad;
      const dLng = (b[0] - a[0]) * toRad;
      const s =
        Math.sin(dLat / 2) ** 2 +
        Math.cos(a[1] * toRad) * Math.cos(b[1] * toRad) * Math.sin(dLng / 2) ** 2;
      return 2 * 6_371_000 * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s));
    };

    const naiveProject = (
      alerts: readonly RawRoadAlert[],
      geometry: LngLat[],
      cum: number[],
      fromMeters: number,
      toMeters: number,
    ) => {
      const scan = (
        lo: number,
        hi: number,
        origin: LngLat,
        visit: (distance: number, along: number) => void,
      ) => {
        if (geometry.length < 2 || hi < lo) return;
        const total = distanceAtVertex(cum, cum.length - 1);
        const from = Math.max(0, lo);
        const to = Math.min(total, hi);
        if (to < from) return;
        const kx = Math.cos((origin[1] * Math.PI) / 180) * METERS_PER_DEGREE_LNG_EQUATOR;
        for (let i = 0; i < geometry.length - 1; i++) {
          if (distanceAtVertex(cum, i + 1) < from) continue;
          if (distanceAtVertex(cum, i) > to) break;
          const start = geometry[i];
          const end = geometry[i + 1];
          if (!start || !end) continue;
          const startAlong = distanceAtVertex(cum, i);
          const length = distanceAtVertex(cum, i + 1) - startAlong;
          const ax = (start[0] - origin[0]) * kx;
          const ay = (start[1] - origin[1]) * METERS_PER_DEGREE_LAT;
          const bx = (end[0] - origin[0]) * kx;
          const by = (end[1] - origin[1]) * METERS_PER_DEGREE_LAT;
          const dx = bx - ax;
          const dy = by - ay;
          const l2 = dx * dx + dy * dy;
          const tMin = length > 0 ? Math.max(0, (from - startAlong) / length) : 0;
          const tMax = length > 0 ? Math.min(1, (to - startAlong) / length) : 0;
          const t = l2 > 0 ? Math.min(tMax, Math.max(tMin, -(ax * dx + ay * dy) / l2)) : tMin;
          visit(Math.hypot(ax + t * dx, ay + t * dy), startAlong + t * length);
        }
      };

      const passesBy = (pt: LngLat) => {
        const near: { along: number; distance: number }[] = [];
        scan(fromMeters, toMeters, pt, (distance, along) => {
          if (distance <= ROAD_ALERT_ON_ROUTE_M) near.push({ along, distance });
        });
        near.sort((a, b) => a.along - b.along);
        const passes: { along: number; distance: number }[] = [];
        for (const c of near) {
          const last = passes[passes.length - 1];
          if (last && c.along - last.along <= SAME_PASS_M) {
            if (c.distance < last.distance) passes[passes.length - 1] = c;
          } else {
            passes.push(c);
          }
        }
        return passes.map((p) => p.along);
      };

      const arrivesAlong = (r: RoadAlertRoad, forward: boolean, along: number) => {
        const step = forward ? -1 : 1;
        let available = 0;
        for (let i = r.anchorIndex; i + step >= 0 && i + step < r.line.length; i += step) {
          const a = r.line[i];
          const b = r.line[i + step];
          if (a && b) available += haversine(a, b);
        }
        if (available < MIN_APPROACH_M || along < MIN_APPROACH_M) return false;
        const distances = [...new Set(APPROACH_SAMPLES_M.map((d) => Math.min(d, available)))];
        for (const d of distances) {
          if (d > along + ROAD_ALERT_ON_ROUTE_M) break;
          let travelled = 0;
          let sample: LngLat | null = null;
          for (let i = r.anchorIndex; i + step >= 0 && i + step < r.line.length; i += step) {
            const a = r.line[i];
            const b = r.line[i + step];
            if (!a || !b) break;
            const len = haversine(a, b);
            if (travelled + len >= d) {
              const t = len > 0 ? (d - travelled) / len : 0;
              sample = [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
              break;
            }
            travelled += len;
          }
          if (!sample) return false;
          let closest = Number.POSITIVE_INFINITY;
          scan(along - 1.5 * d - 5, along, sample, (gap) => {
            if (gap < closest) closest = gap;
          });
          if (closest > ROAD_ALERT_ON_ROUTE_M) return false;
        }
        return true;
      };

      const out = [];
      for (const item of alerts) {
        const accepted: { along: number; coord: LngLat }[] = [];
        for (const r of item.roads) {
          const anchor = r.line[r.anchorIndex];
          if (!anchor) continue;
          for (const along of passesBy(anchor)) {
            const applies =
              (r.forward && arrivesAlong(r, true, along)) ||
              (r.backward && arrivesAlong(r, false, along));
            if (applies) accepted.push({ along, coord: anchor });
          }
        }
        accepted.sort((a, b) => a.along - b.along);
        let prev = Number.NEGATIVE_INFINITY;
        let pass = 0;
        for (const { along, coord } of accepted) {
          if (along - prev <= SAME_PASS_M) continue;
          prev = along;
          out.push({
            id: pass === 0 ? item.id : `${item.id}#${pass}`,
            type: item.type,
            coord,
            alongMeters: along,
            ...(item.speedLimitKmh !== undefined ? { speedLimitKmh: item.speedLimitKmh } : {}),
          });
          pass++;
        }
      }
      return out;
    };

    const makeRoute = (
      n: number,
      lng0: number,
      lat0: number,
      lng1: number,
      lat1: number,
    ): LngLat[] =>
      Array.from({ length: n }, (_, i) => {
        const t = i / (n - 1);
        return [
          lng0 + (lng1 - lng0) * t + Math.sin(t * 20) * 0.002,
          lat0 + (lat1 - lat0) * t + Math.cos(t * 15) * 0.001,
        ] as LngLat;
      });

    const makeAlertsFor = (geom: LngLat[], count: number): RawRoadAlert[] =>
      Array.from({ length: count }, (_, i) => {
        const idx = Math.max(2, Math.min(geom.length - 3, 2 + ((i * 7) % (geom.length - 4))));
        const prev = geom[idx - 1] ?? geom[0] ?? [0, 0];
        const curr = geom[idx] ?? geom[0] ?? [0, 0];
        const next = geom[idx + 1] ?? geom[0] ?? [0, 0];
        const offset = i % 3 === 0 ? 0 : (((i * 19) % 10) - 5) * 0.00005;
        return {
          id: `a-${i}`,
          type: i % 2 === 0 ? "stop" : "speed_camera",
          lng: curr[0] + offset,
          lat: curr[1] + offset,
          roads: [
            {
              wayId: i,
              line: [
                [prev[0] + offset, prev[1] + offset],
                [curr[0] + offset, curr[1] + offset],
                [next[0] + offset, next[1] + offset],
              ],
              anchorIndex: 1,
              forward: i % 4 !== 1,
              backward: i % 4 !== 0,
            },
          ],
        };
      });

    // 1. Out-and-back loop triggering spatial grid (>32 segments, >4 anchors)
    const half = makeRoute(120, 13.0, 52.0, 13.2, 52.1);
    const loopRoute = [...half, ...[...half].reverse().slice(1)];
    const loopAlerts = makeAlertsFor(half, 40);

    // 2. High-latitude route (70°N)
    const highLatRoute = makeRoute(150, 18.9, 70.0, 19.2, 70.15);
    const highLatAlerts = makeAlertsFor(highLatRoute, 40);

    // 3. Polar route (89.95°N -> triggers polar fallback where kx approaches 0)
    const polarRoute = makeRoute(80, 10.0, 89.94, 12.0, 89.96);
    const polarAlerts = makeAlertsFor(polarRoute, 20);

    // 4. Antimeridian crossing route (segments spanning +179.99 -> -179.99 go to overflow)
    const eastLeg = makeRoute(40, 179.92, 10.0, 179.995, 10.01);
    const westLeg = makeRoute(40, -179.995, 10.01, -179.92, 10.02);
    const antiRoute = [...eastLeg, ...westLeg];
    const antiAlerts = [...makeAlertsFor(eastLeg, 12), ...makeAlertsFor(westLeg, 12)];

    for (const [geom, alerts] of [
      [loopRoute, loopAlerts],
      [highLatRoute, highLatAlerts],
      [polarRoute, polarAlerts],
      [antiRoute, antiAlerts],
    ] as const) {
      const cum = cumulativeDistances(geom);
      const total = distanceAtVertex(cum, cum.length - 1);
      const actual = projectRoadAlertsOntoRoute(alerts, geom, cum, {
        fromMeters: 0,
        toMeters: total,
      });
      const expected = naiveProject(alerts, geom, cum, 0, total);
      expect(actual).toEqual(expected);
      expect(actual.length).toBeGreaterThan(0);
    }
  });
});
