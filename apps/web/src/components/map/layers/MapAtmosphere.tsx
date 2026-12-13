"use client";

import { numberAt, useLayerStore, useNavigationStore } from "@openmapx/core";
import type { Map as MapLibreMap, MapSourceDataEvent } from "maplibre-gl";
import { useEffect, useState } from "react";
import { useMap } from "@/integration-api/map/MapContext";
import { mapTerrainProbe } from "@/integration-api/map/terrainProbe";
import { useOfflinePackageActive } from "@/lib/offlineAreas";
import { GlobeProjection } from "./GlobeProjection";
import { TerrainBaseLayer } from "./TerrainBaseLayer";
import { TERRAIN_DEM } from "./terrainStyle";

/** The middle seven heights reject a single spurious peak or pit. */
function mountainousView(map: MapLibreMap, previous: boolean): boolean {
  if (map.getTerrain()?.source !== TERRAIN_DEM) return false;
  const { clientWidth: width, clientHeight: height } = map.getContainer();
  if (!width || !height) return false;
  const heights: number[] = [];
  const probe = mapTerrainProbe(map);
  for (const y of [0.25, 0.5, 0.75]) {
    for (const x of [0.25, 0.5, 0.75]) {
      const { lng, lat } = map.unproject([x * width, y * height]);
      const { state, drawn } = probe.sample([lng, lat]);
      if (state !== "loaded" || drawn === undefined || !Number.isFinite(drawn)) return false;
      heights.push(drawn);
    }
  }
  heights.sort((a, b) => a - b);
  const relief = numberAt(heights, 7) - numberAt(heights, 1);
  return relief >= (previous ? 180 : 320);
}

/** One decision for both the distant air and the terrain under it. */
export function MapAtmosphere() {
  const { mapRef, mapReady } = useMap();
  const terrain = useLayerStore((s) => !s.globeView && s.activeLayer === "terrain");
  const browsing = useNavigationStore((s) => s.status === "idle");
  const offline = useOfflinePackageActive();
  const enabled = mapReady && terrain && browsing && !offline;
  const [mountainous, setMountainous] = useState(false);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !enabled) {
      setMountainous(false);
      return;
    }
    let dirty = true;
    let previous = false;
    let moveCoverage: object | null | undefined;
    const reset = () => {
      dirty = true;
      moveCoverage = undefined;
      if (previous) setMountainous(false);
      previous = false;
    };
    const settle = () => {
      if (!dirty || map.isMoving() || map.getPitch() < 40) return;
      dirty = false;
      const next = mountainousView(map, previous);
      if (next !== previous) setMountainous(next);
      previous = next;
    };
    const move = () => {
      dirty = true;
      settle();
      if (dirty) return;
      // A jump can finish before MapLibre updates the drawn terrain. Cached
      // tiles need no source event, so compare coverage once after rendering.
      moveCoverage = map.terrain?.getCoverageIndex?.();
      dirty = moveCoverage === undefined;
    };
    const idle = () => {
      if (moveCoverage !== undefined) {
        dirty ||= moveCoverage !== map.terrain?.getCoverageIndex?.();
        moveCoverage = undefined;
      }
      settle();
    };
    const pitch = () => {
      if (map.getPitch() < 40) reset();
    };
    const data = (event: MapSourceDataEvent) => {
      if (event.sourceId === TERRAIN_DEM) dirty = true;
    };
    settle();
    map.on("moveend", move);
    map.on("pitch", pitch);
    map.on("sourcedata", data);
    map.on("styledataloading", reset);
    map.on("idle", idle);
    return () => {
      map.off("moveend", move);
      map.off("pitch", pitch);
      map.off("sourcedata", data);
      map.off("styledataloading", reset);
      map.off("idle", idle);
    };
  }, [enabled, mapRef]);

  return (
    <>
      <GlobeProjection mountainous={enabled && mountainous} />
      <TerrainBaseLayer mountainous={enabled && mountainous} />
    </>
  );
}
