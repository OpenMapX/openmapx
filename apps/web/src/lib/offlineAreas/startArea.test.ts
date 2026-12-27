import type { OfflineMapPackageManifest } from "@openmapx/core";
import { expect, it } from "vitest";
import { offlineStartArea } from "./startArea";
import type { OfflinePackageRecord } from "./types";

type Coverage = OfflineMapPackageManifest["coverage"];

const berlin: Coverage = {
  bbox: { west: 13, south: 52, east: 14, north: 53 },
  minZoom: 10,
  maxZoom: 14,
};
const munich: Coverage = {
  bbox: { west: 11, south: 48, east: 12, north: 49 },
  minZoom: 10,
  maxZoom: 14,
};

function resolverOf(areas: Record<string, Coverage>) {
  const record = (id = "") => {
    const coverage = areas[id];
    return coverage && ({ id, manifest: { coverage } } as OfflinePackageRecord);
  };
  return {
    compatiblePackageIds: () => Object.keys(areas),
    get: record,
    packageForCoordinate: ([lng, lat]: [number, number]) =>
      record(
        Object.keys(areas).find((id) => {
          const bbox = areas[id]?.bbox;
          return (
            bbox && lng >= bbox.west && lng <= bbox.east && lat >= bbox.south && lat <= bbox.north
          );
        }),
      ),
  };
}
const resolver = resolverOf({ berlin, munich });

it("keeps a view that shows a downloaded area", () => {
  expect(offlineStartArea({ center: [13.4, 52.5], zoom: 12 }, resolver)).toBeUndefined();
});

it("opens the area around the view when that is zoomed out too far to show it", () => {
  expect(offlineStartArea({ center: [11.5, 48.5], zoom: 5 }, resolver)).toBe(munich);
});

it("opens the closest area from anywhere else", () => {
  expect(offlineStartArea({ center: [10, 53.5], zoom: 12 }, resolver)).toBe(berlin);
  expect(offlineStartArea({ center: [0, 20], zoom: 2 }, resolver)).toBe(munich);
  expect(offlineStartArea({ center: [0, 20], zoom: 2 }, resolverOf({}))).toBeUndefined();
});
