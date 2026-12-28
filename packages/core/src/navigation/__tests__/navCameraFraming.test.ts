import { describe, expect, it } from "vitest";
import type { LngLat } from "../../types/geometry";
import { cumulativeDistances } from "../deadReckon";
import {
  approachTargetZoom,
  junctionFitZoom,
  lookAheadBearing,
  lookAheadMeters,
  NAV_CAMERA_PROFILE,
  speedZoom,
} from "../navCameraFraming";

// ~1 m of latitude is 1/111_195 degrees; at the equator longitude matches.
const M = 1 / 111_195;

// Straight north for 100 m, then east for 100 m.
const lShape: LngLat[] = [
  [0, 0],
  [0, 100 * M],
  [100 * M, 100 * M],
];
const lShapeCum = cumulativeDistances(lShape);

// 200 m straight east.
const straightEast: LngLat[] = [
  [0, 0],
  [200 * M, 0],
];
const eastCum = cumulativeDistances(straightEast);

const viewport = { width: 400, height: 800 };
const noPadding = { top: 0, bottom: 0, left: 0, right: 0 };

function mercX(lng: number): number {
  return (lng + 180) / 360;
}
function mercY(lat: number): number {
  const s = Math.sin((lat * Math.PI) / 180);
  return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
}

describe("navCameraFraming", () => {
  it("clamps the look-ahead distance", () => {
    expect(lookAheadMeters(0)).toBe(25);
    expect(lookAheadMeters(14)).toBeCloseTo(42);
    expect(lookAheadMeters(60)).toBe(150);
    expect(lookAheadMeters(-3)).toBe(25);
  });

  it("aims at the bend ahead, not the local segment", () => {
    // At 80 m the local segment points north (0°); 42 m ahead lies 22 m east.
    const bearing = lookAheadBearing(lShape, lShapeCum, 80, 42);
    expect(bearing).not.toBeNull();
    expect(bearing ?? 0).toBeGreaterThan(20);
    expect(bearing ?? 0).toBeLessThan(90);
  });

  it("aims no further than a limit, such as the junction of an upcoming turn", () => {
    // Limited to 90 m, the target stays on the northbound leg.
    expect(lookAheadBearing(lShape, lShapeCum, 80, 42, 90)).toBeCloseTo(0, 0);
    // Within 2 m of the limit there is nothing to aim at: the caller keeps the local bearing.
    expect(lookAheadBearing(lShape, lShapeCum, 89, 42, 90)).toBeNull();
    // A limit behind the position is ignored.
    expect(lookAheadBearing(lShape, lShapeCum, 80, 42, 50)).toBeGreaterThan(20);
  });

  it("aims at the final point when the route ends inside the look-ahead", () => {
    expect(lookAheadBearing(straightEast, eastCum, 190, 42)).toBeCloseTo(90, 0);
  });

  it("returns null on the last 5 m", () => {
    expect(lookAheadBearing(straightEast, eastCum, 197, 42)).toBeNull();
  });

  it("fits at pitch 0 like the flat Web Mercator bounding-box zoom", () => {
    // Legs 200 m east-west through the centre; the 400 px width binds.
    const legs: LngLat[] = [
      [-100 * M, 0],
      [100 * M, 0],
    ];
    const span = mercX(100 * M) - mercX(-100 * M);
    const oracle = Math.log2(400 / (span * 512));
    const zoom = junctionFitZoom({
      legs,
      center: [0, 0],
      bearing: 0,
      pitch: 0,
      viewport,
      padding: noPadding,
      maxZoom: 22,
    });
    expect(zoom).toBeCloseTo(oracle, 1);
    expect(zoom).toBeLessThanOrEqual(oracle + 1e-9);
  });

  it("honours padding on the binding side", () => {
    const legs: LngLat[] = [
      [0, 100 * M],
      [0, -100 * M],
    ];
    const span = mercY(-100 * M) - mercY(100 * M);
    const oracle = Math.log2(400 / (span * 512));
    const zoom = junctionFitZoom({
      legs,
      center: [0, 0],
      bearing: 0,
      pitch: 0,
      viewport,
      padding: { top: 300, bottom: 100, left: 0, right: 0 },
      maxZoom: 22,
    });
    expect(zoom).toBeCloseTo(oracle, 1);
  });

  it("longer legs or a steeper pitch never fit at a higher zoom", () => {
    const base = {
      center: [0, 0] as LngLat,
      bearing: 0,
      viewport,
      padding: { top: 200, bottom: 100, left: 20, right: 20 },
      maxZoom: 18,
    };
    const shortLegs: LngLat[] = [
      [0, -40 * M],
      [0, 0],
      [40 * M, 0],
    ];
    const longLegs: LngLat[] = [
      [0, -120 * M],
      [0, 0],
      [120 * M, 0],
    ];
    expect(junctionFitZoom({ ...base, legs: longLegs, pitch: 55 })).toBeLessThanOrEqual(
      junctionFitZoom({ ...base, legs: shortLegs, pitch: 55 }),
    );
    // A point ahead of the centre is foreshortened by pitch, so a tilted camera
    // fits it at a zoom no lower than a flat one (that is why tilt shows more road).
    const ahead: LngLat[] = [[0, 300 * M]];
    expect(junctionFitZoom({ ...base, legs: ahead, pitch: 68 })).toBeGreaterThan(
      junctionFitZoom({ ...base, legs: ahead, pitch: 0 }),
    );
    // A point far behind the centre does not fit at the cap.
    const behind: LngLat[] = [[0, -5000 * M]];
    expect(junctionFitZoom({ ...base, legs: behind, pitch: 68, maxZoom: 18 })).toBeLessThan(18);
  });

  it("fits a place however far away it is", () => {
    const span = mercY(-1) - mercY(0);
    const zoom = junctionFitZoom({
      legs: [[0, -1]],
      center: [0, 0],
      bearing: 0,
      pitch: 0,
      viewport,
      padding: noPadding,
      maxZoom: 17,
    });
    expect(zoom).toBeCloseTo(Math.log2(viewport.height / 2 / (span * 512)), 1);
  });

  it("never returns more than maxZoom", () => {
    expect(
      junctionFitZoom({
        legs: [[0, 0]],
        center: [0, 0],
        bearing: 0,
        pitch: 60,
        viewport,
        padding: noPadding,
        maxZoom: 17.5,
      }),
    ).toBe(17.5);
  });

  it("frames between the speed zoom and the cap", () => {
    expect(approachTargetZoom(15.7, 16.4, 17.5)).toBeCloseTo(16.4);
    expect(approachTargetZoom(15.7, 19, 17.5)).toBe(17.5);
    expect(approachTargetZoom(16, 15, 17.5)).toBe(16);
  });

  it("matches the spec's speed zoom curves", () => {
    expect(speedZoom(13.9, "2d")).toBeCloseTo(15.74, 1);
    expect(speedZoom(13.9, "3d")).toBeCloseTo(16.62, 1);
    expect(speedZoom(33.3, "3d")).toBe(15);
    expect(speedZoom(0, "3d")).toBe(17.8);
    expect(speedZoom(0, "2d")).toBe(17);
    expect(speedZoom(50, "2d")).toBe(14);
    expect(speedZoom(-1, "2d")).toBe(17);
  });

  it("pins the camera profiles", () => {
    expect(NAV_CAMERA_PROFILE["2d"]).toEqual({
      drivingPitch: 55,
      approachPitch: 60,
      approachZoomCap: 17.5,
      maxPitch: 60,
    });
    expect(NAV_CAMERA_PROFILE["3d"]).toEqual({
      drivingPitch: 62,
      approachPitch: 68,
      approachZoomCap: 18,
      maxPitch: 70,
    });
  });

  it("matches exact reference projection across randomized bearings, pitches, paddings, and edge cases", () => {
    const FOV_RAD = 0.6435011087932844;
    const FIT_STEP = 0.05;
    const refMercator = ([lng, lat]: LngLat): [number, number] => {
      const clamped = Math.max(Math.min(lat, 85.0511), -85.0511);
      const s = Math.sin((clamped * Math.PI) / 180);
      return [(lng + 180) / 360, 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)];
    };
    const refJunctionFitZoom = (input: Parameters<typeof junctionFitZoom>[0]): number => {
      const pts = input.legs.map(refMercator);
      const [cx, cy] = refMercator(input.center);
      const fits = (zoom: number): boolean => {
        const worldSize = (input.tileSize ?? 512) * 2 ** zoom;
        const b = (input.bearing * Math.PI) / 180;
        const p = (input.pitch * Math.PI) / 180;
        const dist = input.viewport.height / 2 / Math.tan(FOV_RAD / 2);
        const scx =
          input.padding.left +
          (input.viewport.width - input.padding.left - input.padding.right) / 2;
        const scy =
          input.padding.top +
          (input.viewport.height - input.padding.top - input.padding.bottom) / 2;
        const cosB = Math.cos(b);
        const sinB = Math.sin(b);
        for (const [mx, my] of pts) {
          const dx = (mx - cx) * worldSize;
          const dy = (my - cy) * worldSize;
          const x = dx * cosB + dy * sinB;
          const y = -dx * sinB + dy * cosB;
          const ahead = -y;
          const depth = dist + ahead * Math.sin(p);
          if (depth <= 1e-6) return false;
          const scale = dist / depth;
          const sx = scx + x * scale;
          const sy = scy - ahead * Math.cos(p) * scale;
          if (
            sx < input.padding.left - 1e-6 ||
            sx > input.viewport.width - input.padding.right + 1e-6
          )
            return false;
          if (
            sy < input.padding.top - 1e-6 ||
            sy > input.viewport.height - input.padding.bottom + 1e-6
          )
            return false;
        }
        return true;
      };
      let steps = 0;
      let hi = Math.ceil(input.maxZoom / FIT_STEP);
      while (steps < hi) {
        const mid = Math.floor((steps + hi) / 2);
        if (fits(input.maxZoom - mid * FIT_STEP)) hi = mid;
        else steps = mid + 1;
      }
      return input.maxZoom - steps * FIT_STEP;
    };

    let seed = 1337;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    let mismatches = 0;
    for (let trial = 0; trial < 300; trial++) {
      const centerLng = (rand() - 0.5) * 340;
      const centerLat = (rand() - 0.5) * 140;
      const count = trial % 25 === 0 ? 0 : 1 + Math.floor(rand() * 140);
      const spread = 10 ** (-4 + rand() * 3.5);
      const legs: LngLat[] = Array.from({ length: count }, () => [
        centerLng + (rand() - 0.5) * spread,
        Math.max(-85, Math.min(85, centerLat + (rand() - 0.5) * spread)),
      ]);
      const width = 200 + Math.floor(rand() * 1200);
      const height = 200 + Math.floor(rand() * 1200);
      const padLeft = Math.floor(rand() * (width * 0.35));
      const padRight = Math.floor(rand() * (width * 0.35));
      const padTop = Math.floor(rand() * (height * 0.35));
      const padBottom = Math.floor(rand() * (height * 0.35));
      const input = {
        legs,
        center: [centerLng, centerLat] as LngLat,
        bearing: rand() * 720 - 360,
        pitch: rand() * 75,
        viewport: { width, height },
        padding: { top: padTop, bottom: padBottom, left: padLeft, right: padRight },
        maxZoom: trial % 30 === 0 ? 0 : 12 + rand() * 10,
        tileSize: trial % 2 === 0 ? 512 : 256,
      };
      if (junctionFitZoom(input) !== refJunctionFitZoom(input)) mismatches++;
    }

    // Degenerate padding where left + right exceeds viewport width.
    const degenerate = {
      legs: [[0.001, 0.001] as LngLat],
      center: [0, 0] as LngLat,
      bearing: 45,
      pitch: 60,
      viewport: { width: 200, height: 400 },
      padding: { top: 50, bottom: 50, left: 120, right: 120 },
      maxZoom: 18,
    };
    if (junctionFitZoom(degenerate) !== refJunctionFitZoom(degenerate)) mismatches++;

    expect(mismatches).toBe(0);
  });
});
