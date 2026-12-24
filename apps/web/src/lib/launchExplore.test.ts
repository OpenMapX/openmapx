import type * as maplibregl from "maplibre-gl";
import { expect, it, vi } from "vitest";
import { frameSearchArea } from "./launchExplore";

const frameBoundsInstant = vi.hoisted(() => vi.fn());
vi.mock("./cameraFraming", () => ({ frameBoundsInstant }));

it("puts the map on the area around a place", () => {
  const map = {} as maplibregl.Map;
  frameSearchArea(map, { coordinates: [6.96, 50.94], radiusMetres: 4_000 });
  const [framed, [[west, south], [east, north]]] = frameBoundsInstant.mock.calls[0] ?? [];
  expect(framed).toBe(map);
  expect((west + east) / 2).toBeCloseTo(6.96);
  expect((south + north) / 2).toBeCloseTo(50.94);
  // 4 km either way, and as wide on the ground as it is high.
  expect((north - south) * 111.32).toBeCloseTo(8, 0);
  expect((east - west) * 111.32 * Math.cos((50.94 * Math.PI) / 180)).toBeCloseTo(8, 0);
});

it("does nothing without a map", () => {
  frameBoundsInstant.mockClear();
  frameSearchArea(null, { coordinates: [0, 0], radiusMetres: 1_000 });
  expect(frameBoundsInstant).not.toHaveBeenCalled();
});
