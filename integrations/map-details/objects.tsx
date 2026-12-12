"use client";

import { sampleTerrainGrid } from "@openmapx/core";
import type { Attribution } from "@openmapx/integration-framework";
import type { Map as MaplibreMap, MapSourceDataEvent } from "maplibre-gl";
import { useEffect, useMemo, useRef, useState } from "react";
import { addLayerInSlot, moveLayerToSlot } from "@/integration-api/map/layerStack";
import {
  sceneSlot,
  useNavigationSceneStore,
  useSceneSlot,
} from "@/integration-api/map/navigationScene";
import {
  type SceneLight,
  sunVector,
  useSceneLight,
  useSceneLightStore,
} from "@/integration-api/map/sceneLight";
import { useReducedSceneDetail } from "@/integration-api/map/sceneQuality";
import { subscribeStyleLoaded } from "@/integration-api/map/styleLoadedSync";
import { mapTerrainProbe } from "@/integration-api/map/terrainProbe";
import { useRenderedMapAttributions } from "@/integration-api/overlay/useRenderedMapAttributions";
import { findForestSource } from "./web/basemap-source";
import type { Instances, ModelKind } from "./web/derive/forest";
import { LRU } from "./web/lru";
import type { MapDetailsObjectsLayer, ObjectLighting } from "./web/objects-layer";
import {
  CELL_CACHE_SIZE,
  cellKey,
  FURNITURE_MIN_ZOOM,
  type Selection,
  selectInstances,
  visibleCells,
} from "./web/selection";
import { detectTier, TIER_BUDGETS } from "./web/tiers";
import type { MapDetailsWorkerClient } from "./web/worker-client";

/** Above the 3D buildings (order 5) and the landmark models (order 12). */
const OBJECTS_SLOT_ORDER = 13;
/** The street objects 3D navigation keeps: the ones that tell a driver something. */
const NAVIGATION_KINDS = new Set<ModelKind>(["signal", "stop", "give_way"]);
const RELEASE_AFTER_MS = 30_000;
const MOVE_DEBOUNCE_MS = 150;
const MOVE_REBUILD_M = 150;
const SELECT_THROTTLE_MS = 250;
const INITIAL_RETRY_MS = 250;
const MAX_RETRY_MS = 30_000;
export const MIN_ZOOM = 16;
const TERRAIN_GRID = 9;
const CELL_ZOOM = 16;

/** The three.js side of the shared scene light. */
export function lightingOf(light: SceneLight): ObjectLighting {
  return {
    direction: sunVector(light),
    color: light.sunColor,
    intensity: light.sunIntensity,
    ambientColor: light.ambientColor,
    ambientIntensity: light.ambientIntensity,
    night: light.night,
  };
}

function cellBounds(x: number, y: number): [number, number, number, number] {
  const n = 2 ** CELL_ZOOM;
  const lat = (row: number) =>
    (Math.atan(Math.sinh(Math.PI * (1 - (2 * row) / n))) * 180) / Math.PI;
  return [(x / n) * 360 - 180, lat(y + 1), ((x + 1) / n) * 360 - 180, lat(y)];
}

function groundDistanceM(a: { lng: number; lat: number }, b: { lng: number; lat: number }): number {
  const dx = (a.lng - b.lng) * Math.cos((a.lat * Math.PI) / 180) * 111_320;
  const dy = (a.lat - b.lat) * 110_540;
  return Math.hypot(dx, dy);
}

function deviceTier() {
  const nav = typeof navigator === "undefined" ? undefined : navigator;
  return detectTier({
    pointerCoarse:
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(pointer: coarse)").matches,
    deviceMemory: (nav as { deviceMemory?: number } | undefined)?.deviceMemory,
    hardwareConcurrency: nav?.hardwareConcurrency,
  });
}

type ForestSource = ReturnType<typeof findForestSource>;

interface CachedCell {
  instances: Instances[] | undefined;
  retry?: { at: number; delay: number };
}

/** The live source may acquire templates only after its TileJSON arrives. */
export function useForestSource(map: MaplibreMap | null, enabled: boolean): ForestSource {
  const [source, setSource] = useState<ForestSource>(null);
  useEffect(() => {
    if (!map || !enabled) {
      setSource(null);
      return;
    }
    const refresh = () => {
      const next = findForestSource(map.getStyle(), (id) => map.getSource(id));
      setSource((previous) =>
        previous?.maxzoom === next?.maxzoom &&
        previous?.templates.join(" ") === next?.templates.join(" ")
          ? previous
          : next,
      );
    };
    const metadata = (event: MapSourceDataEvent) => {
      if (event.sourceDataType === "metadata") refresh();
    };
    refresh();
    map.on("style.load", refresh);
    map.on("sourcedata", metadata);
    return () => {
      map.off("style.load", refresh);
      map.off("sourcedata", metadata);
    };
  }, [map, enabled]);
  return enabled ? source : null;
}

/**
 * Forests and street objects (spec §6.3, §6.4): three.js loads on first
 * eligible view and is released 30 s after deactivation; z16 cells around the
 * view are filled by the worker and the nearest instances drawn within the
 * device budget; cells wait for exact terrain before they show.
 */
export function useMapDetailsObjects({
  map,
  active,
  forest,
  mode = "full",
  zoom,
  client,
  streetTemplate,
  satellite,
  contributors,
}: {
  map: MaplibreMap | null;
  active: boolean;
  forest: ForestSource;
  zoom: number;
  /** `navigation`: no forests or furniture, only the street signs a driver uses. */
  mode?: "full" | "navigation";
  client: MapDetailsWorkerClient | null;
  streetTemplate: string | null;
  satellite: boolean;
  contributors: readonly Attribution[];
}): void {
  const [scene, setScene] = useState<{ layer: MapDetailsObjectsLayer } | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const light = useSceneLight((l) => l);
  const slot = useSceneSlot();
  const navigation = mode === "navigation";
  const objectsActive =
    active &&
    !unsupported &&
    (!!forest || (!!streetTemplate && (!navigation || zoom >= FURNITURE_MIN_ZOOM)));
  const cells = useRef(new LRU<string, CachedCell>(CELL_CACHE_SIZE));
  const budget = useMemo(() => TIER_BUDGETS[deviceTier()], []);

  // Reuse loaded cells and in-flight requests across changes in detail.
  const reduced = useReducedSceneDetail() && !!forest;
  const reducedRef = useRef(reduced);
  const reselect = useRef<(() => void) | null>(null);
  useEffect(() => {
    reducedRef.current = reduced;
    reselect.current?.();
  }, [reduced]);

  // Load three.js on the first eligible view and release it after a while inactive.
  useEffect(() => {
    if (objectsActive) {
      if (scene) return;
      let cancelled = false;
      void import("./web/scene").then(({ createMapDetailsScene }) => {
        if (cancelled) return;
        setScene(
          createMapDetailsScene({
            lighting: lightingOf(useSceneLightStore.getState().light),
            onUnsupported: () => setUnsupported(true),
          }),
        );
      });
      return () => {
        cancelled = true;
      };
    }
    if (!scene) return;
    // Dropping the scene disposes it (the effect below).
    const timer = setTimeout(() => {
      cells.current.clear();
      setScene(null);
    }, RELEASE_AFTER_MS);
    return () => clearTimeout(timer);
  }, [objectsActive, scene]);

  useEffect(() => () => scene?.layer.dispose(), [scene]);

  // Keep the custom layer on the map while active, across style swaps. During
  // 3D navigation it sits above the route, like the buildings.
  useEffect(() => {
    if (!map || !scene || !objectsActive) return;
    const { layer } = scene;
    const unsubscribe = subscribeStyleLoaded(map, () => {
      if (!map.getLayer(layer.id)) {
        const current = sceneSlot(useNavigationSceneStore.getState().active);
        addLayerInSlot(map, layer, current, OBJECTS_SLOT_ORDER);
      }
    });
    return () => {
      unsubscribe();
      if (map.getLayer(layer.id)) map.removeLayer(layer.id);
    };
  }, [map, scene, objectsActive]);

  useEffect(() => {
    if (!map || !scene) return;
    moveLayerToSlot(map, scene.layer.id, slot, OBJECTS_SLOT_ORDER);
  }, [map, scene, slot]);

  useEffect(() => {
    scene?.layer.setLighting(lightingOf(light));
  }, [scene, light]);

  useEffect(() => {
    if (!scene || !objectsActive || !navigation || !streetTemplate) return;
    const { setDrawnSignals } = useNavigationSceneStore.getState();
    scene.layer.setSignalReporter(setDrawnSignals);
    return () => {
      scene.layer.setSignalReporter(undefined);
      setDrawnSignals(new Set());
    };
  }, [scene, objectsActive, navigation, streetTemplate]);

  // Fill the cells around the view and select what to draw.
  useEffect(() => {
    if (!map || !scene || !client || !objectsActive) return;
    const { layer } = scene;
    const probe = mapTerrainProbe(map);
    let grids = new Map<string, ReturnType<typeof sampleTerrainGrid>>();
    let sampledCells: Selection["cells"] = [];
    let gridZoom = -1;
    const pending = new Map<string, AbortController>();
    const sourceKey = `${streetTemplate ?? ""}|${forest?.templates.join(" ") ?? ""}|${forest?.maxzoom ?? ""}`;
    let lastCentre: { lng: number; lat: number } | null = null;
    let debounce: ReturnType<typeof setTimeout> | undefined;
    let selectTimer: ReturnType<typeof setTimeout> | undefined;
    let lastSelect = 0;

    const viewCells = () => {
      const bounds = map.getBounds();
      const canvas = map.getCanvas();
      // The ground under the bottom centre of the screen: the camera's foreground.
      const foreground = map.unproject([canvas.clientWidth / 2, canvas.clientHeight]);
      return visibleCells(
        [bounds.getWest(), bounds.getSouth(), bounds.getEast(), bounds.getNorth()],
        [foreground.lng, foreground.lat],
      );
    };

    const select = () => {
      clearTimeout(selectTimer);
      selectTimer = undefined;
      lastSelect = Date.now();
      const centre = map.getCenter();
      const zoom = map.getZoom();
      const chosen = new Map<string, Instances[]>();
      if (zoom >= MIN_ZOOM)
        for (const cell of viewCells()) {
          const key = cellKey(cell.x, cell.y);
          const instances = cells.current.get(`${sourceKey}|${key}`)?.instances;
          if (!instances) continue;
          chosen.set(
            key,
            navigation ? instances.filter((set) => NAVIGATION_KINDS.has(set.kind)) : instances,
          );
        }
      const selection = selectInstances(
        chosen,
        centre,
        { ...budget, reduced: reducedRef.current },
        zoom,
      );
      // The selection bounds the grid cache. Pass one coherent batch to the renderer.
      const previous = gridZoom === Math.floor(zoom) ? grids : undefined;
      gridZoom = Math.floor(zoom);
      sampledCells = selection.cells;
      grids = new Map();
      for (const cell of sampledCells) {
        const grid = previous?.get(cell.key);
        grids.set(
          cell.key,
          grid === undefined
            ? sampleTerrainGrid(probe, ...cellBounds(cell.x, cell.y), TERRAIN_GRID)
            : grid,
        );
      }
      layer.setInstances(selection, [centre.lng, centre.lat], grids, satellite);
    };
    const scheduleSelect = () => {
      if (selectTimer) return;
      const wait = SELECT_THROTTLE_MS - (Date.now() - lastSelect);
      if (wait <= 0) select();
      else selectTimer = setTimeout(select, wait);
    };

    const rebuild = () => {
      clearTimeout(debounce);
      debounce = undefined;
      const centre = map.getCenter();
      lastCentre = { lng: centre.lng, lat: centre.lat };
      // Frequent moveend events must let slow requests for the same cells finish.
      // Drop outgoing cells first so the queue stays within the view cap.
      const wanted = new Map<string, { x: number; y: number }>();
      if (map.getZoom() >= (navigation ? FURNITURE_MIN_ZOOM : MIN_ZOOM)) {
        for (const cell of viewCells()) wanted.set(`${sourceKey}|${cellKey(cell.x, cell.y)}`, cell);
      }
      for (const [key, request] of pending) {
        if (wanted.has(key)) continue;
        pending.delete(key);
        request.abort();
      }
      const now = Date.now();
      for (const [key, cell] of wanted) {
        if (pending.has(key)) continue;
        const cached = cells.current.peek(key);
        if (cached && (!cached.retry || cached.retry.at > now)) continue;
        // Retry only on rebuilds. Keep any usable half on screen through the
        // next attempt, backing off per cell during a sustained outage.
        const retryLater = (instances: Instances[] | undefined) => {
          const delay = cached?.retry
            ? Math.min(MAX_RETRY_MS, cached.retry.delay * 2)
            : INITIAL_RETRY_MS;
          cells.current.set(key, { instances, retry: { at: Date.now() + delay, delay } });
        };
        const request = new AbortController();
        pending.set(key, request);
        client
          .objects(
            {
              cellX: cell.x,
              cellY: cell.y,
              streetTemplate,
              basemapTemplates: forest?.templates ?? [],
              basemapMaxzoom: forest?.maxzoom ?? 14,
            },
            request.signal,
          )
          .then((instances) => {
            if (!instances || request.signal.aborted) return;
            if (instances.partial) retryLater(instances);
            else cells.current.set(key, { instances });
            scheduleSelect();
          })
          .catch(() => {
            if (!request.signal.aborted) retryLater(cached?.instances);
          })
          .finally(() => {
            if (pending.get(key) === request) pending.delete(key);
          });
      }
      select();
    };

    // MapLibre updates drawn coverage after the tile event. Coalesce arrivals
    // and let a settled rebuild take the same batch when it comes first.
    const scheduleTerrain = () => {
      if (!selectTimer) selectTimer = setTimeout(select, SELECT_THROTTLE_MS);
    };
    const invalidateTerrain = () => {
      if (!grids.size || !probe.enabled()) return;
      grids.clear();
      if (navigation) layer.invalidateSignalGround();
      scheduleTerrain();
    };
    // A cached pan need not send a source event. MapLibre keeps the same
    // coverage index until its drawn tiles or DEM change. Compare across the
    // camera's next render, even when a jump rebuilds before zoom fires.
    let beforeMove: object | null | undefined;
    const onMove = () => {
      if (beforeMove === undefined) beforeMove = map.terrain?.getCoverageIndex?.();
      if (lastCentre && groundDistanceM(map.getCenter(), lastCentre) > MOVE_REBUILD_M) rebuild();
    };
    const onRender = () => {
      if (beforeMove === undefined) return;
      const previous = beforeMove;
      beforeMove = undefined;
      if (previous !== map.terrain?.getCoverageIndex?.()) invalidateTerrain();
    };
    const onMoveEnd = () => {
      if (map.terrain && !map.terrain.getCoverageIndex) invalidateTerrain();
      clearTimeout(debounce);
      debounce = setTimeout(rebuild, MOVE_DEBOUNCE_MS);
    };
    const onZoom = () => {
      if (Math.floor(map.getZoom()) !== gridZoom) invalidateTerrain();
    };
    const onSourceData = (event: MapSourceDataEvent) => {
      if (!grids.size || !event.sourceId || event.sourceId !== map.getTerrain()?.source) return;
      if (event.sourceDataType === "idle" || event.sourceDataType === "visibility") return;
      const tile = event.coord?.canonical;
      const span = tile ? 2 ** (CELL_ZOOM - tile.z) : 0;
      const west = tile ? tile.x * span + (event.coord.wrap ?? 0) * 2 ** CELL_ZOOM : 0;
      const north = tile ? tile.y * span : 0;
      const previousSize = grids.size;
      for (const cell of sampledCells) {
        // The sampled grid includes both edges of a cell.
        if (
          tile &&
          (cell.x > west + span || cell.x + 1 < west || cell.y > north + span || cell.y + 1 < north)
        )
          continue;
        grids.delete(cell.key);
      }
      if (grids.size !== previousSize) {
        if (navigation) layer.invalidateSignalGround(grids);
        scheduleTerrain();
      }
    };
    const onTerrain = () => {
      grids.clear();
      select();
    };

    reselect.current = select;
    rebuild();
    map.on("moveend", onMoveEnd);
    map.on("move", onMove);
    map.on("render", onRender);
    map.on("zoom", onZoom);
    map.on("sourcedataloading", onSourceData);
    map.on("sourcedata", onSourceData);
    map.on("terrain", onTerrain);
    map.on("style.load", onTerrain);
    return () => {
      reselect.current = null;
      for (const request of pending.values()) request.abort();
      pending.clear();
      clearTimeout(debounce);
      clearTimeout(selectTimer);
      map.off("moveend", onMoveEnd);
      map.off("move", onMove);
      map.off("render", onRender);
      map.off("zoom", onZoom);
      map.off("sourcedataloading", onSourceData);
      map.off("sourcedata", onSourceData);
      map.off("terrain", onTerrain);
      map.off("style.load", onTerrain);
    };
    // A street template that arrives after the first rebuild (a late TileJSON) fills the cells again.
  }, [map, scene, client, objectsActive, budget, streetTemplate, navigation, forest, satellite]);

  // OpenStreetMap is owed only while street objects are drawn; planted forests come from the basemap.
  const attribution = useMemo(
    () => ({
      resolveCustomContributors: (): readonly Attribution[] =>
        scene?.layer.drewMapped() ? contributors : [],
    }),
    [scene, contributors],
  );
  useRenderedMapAttributions("map-details-objects", [], objectsActive && !!scene, attribution);
}
