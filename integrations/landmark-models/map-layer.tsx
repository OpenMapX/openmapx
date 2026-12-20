"use client";

import {
  type BuildingReplacement,
  createPlace,
  PANEL,
  useBuildingReplacementStore,
  useNavigationStore,
  usePlaceStore,
  useSidebarStore,
} from "@openmapx/core";
import type { Attribution } from "@openmapx/integration-framework";
import type { Map as MaplibreMap, MapMouseEvent, MapSourceDataEvent } from "maplibre-gl";
import { useEffect, useMemo, useRef, useState } from "react";
import { addLayerInSlot, moveLayerToSlot } from "@/integration-api/map/layerStack";
import { useMap } from "@/integration-api/map/MapContext";
import {
  getMapClickOwner,
  registerCustomMapHitTester,
} from "@/integration-api/map/mapClickOwnership";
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
import { useMapOverlayInteraction } from "@/integration-api/map/useMapOverlayInteraction";
import { useMapStyleEffect } from "@/integration-api/map/useMapStyleEffect";
import { useOverlayLayerVisible } from "@/integration-api/overlay/useOverlayStoreState";
import { useRenderedMapAttributions } from "@/integration-api/overlay/useRenderedMapAttributions";
import { useEnv } from "@/integration-api/runtime/EnvProvider";
import { eligible } from "./web/area";
import { acceptableHull, derivedHull, toReplacement } from "./web/footprint";
import { groundHeight } from "./web/grounding";
import { type Candidate, LandmarkCatalogue } from "./web/loader";
import { viewOf, watchLandmarks } from "./web/refresh";
import type { LandmarkScene, ModelLighting, PlacedModel } from "./web/scene";

const OWNER = "landmark-models";

/** The three.js side of the shared scene light. */
function lightingOf(light: SceneLight): ModelLighting {
  return {
    direction: sunVector(light),
    color: light.sunColor,
    intensity: light.sunIntensity,
    ambientColor: light.ambientColor,
    ambientIntensity: light.ambientIntensity,
  };
}
const LAYER_ID = "openmapx-landmark-models";
/** The 3D view draws extrusions only while the camera is tilted past this. */
const TILT_THRESHOLD = 0.5;
const MIN_ZOOM = 13;
const DEFAULT_DETAIL_ZOOM = 17;
const RELEASE_AFTER_MS = 30_000;
/**
 * Above the 3D buildings (order 5): translucent model parts write no depth,
 * so extrusions drawn after them would paint over them.
 */
const SLOT_ORDER = 12;

type Polygonal = NonNullable<Candidate["asset"]["footprint"]>;

/**
 * The outline that hides a model's buildings: the provider's footprint, or,
 * where allowed, the hull of the low model's base when it is plausible.
 * Hulls are cached per asset in `hulls`.
 */
function footprintOf(
  candidate: Candidate,
  scene: LandmarkScene | null,
  hulls: Map<string, Polygonal | null>,
): Polygonal | undefined {
  const { asset } = candidate;
  if (asset.footprint) return asset.footprint;
  if (!asset.derivedFootprintAllowed) return undefined;
  if (!hulls.has(asset.id)) {
    const low = scene?.models.get(asset.id, "low");
    if (!low) return undefined;
    const hull = derivedHull(low.positions, asset.anchor);
    hulls.set(asset.id, hull && acceptableHull(hull, asset.bounds) ? hull : null);
  }
  return hulls.get(asset.id) ?? undefined;
}

/**
 * Icons and circles drawn above the models (basemap POIs, saved places, stops)
 * keep their clicks: a person taps what they see on top.
 */
function markerAbove(map: MaplibreMap, point: { x: number; y: number }): boolean {
  const order = map.getLayersOrder();
  const own = order.indexOf(LAYER_ID);
  if (own < 0) return false;
  const layers = order.slice(own + 1).filter((id) => {
    const type = map.getLayer(id)?.type;
    return type === "circle" || (type === "symbol" && !!map.getLayoutProperty(id, "icon-image"));
  });
  if (layers.length === 0) return false;
  return map.queryRenderedFeatures([point.x, point.y], { layers }).length > 0;
}

/**
 * Landmark models in the 3D view: active while the 3D view is selected, the
 * camera is tilted and close enough, navigation is idle and the basemap's
 * buildings can be masked. three.js is loaded only on first activation.
 */
export function LandmarkModelsLayer(): null {
  const mapContext = useMap();
  const { mapRef, mapReady } = mapContext;
  const { apiUrl } = useEnv();
  const selected = useOverlayLayerVisible("3d-buildings");
  const navigating = useNavigationStore((s) => s.status !== "idle");
  const sceneSlotNow = useSceneSlot();
  const maskingAvailable = useBuildingReplacementStore((s) => s.maskingAvailable);
  const light = useSceneLight((l) => l);
  const [cameraReady, setCameraReady] = useState(false);
  const [unsupported, setUnsupported] = useState(false);
  const [scene, setScene] = useState<LandmarkScene | null>(null);
  const sceneRef = useRef<LandmarkScene | null>(null);
  sceneRef.current = scene;
  // During navigation only the 3D navigation view draws landmarks.
  const sceneActive = useNavigationSceneStore((s) => s.active);
  const active =
    selected && cameraReady && (!navigating || sceneActive) && maskingAvailable && !unsupported;

  const catalogue = useMemo(() => new LandmarkCatalogue({ apiUrl }), [apiUrl]);
  const byId = useRef(new Map<string, Candidate>());
  const grounds = useRef(new Map<string, number>());
  const hulls = useRef(new Map<string, Polygonal | null>());
  const drawn = useRef<readonly string[]>([]);
  const publishedKey = useRef<string | null>("");
  const placement = useRef<{ place(): void; updateQuality(): void } | null>(null);
  const map = mapRef.current;

  /** Placed models hide their buildings, whether or not they are in view right now. */
  const publish = (ids: readonly string[]) => {
    const replacements: BuildingReplacement[] = [];
    for (const id of ids) {
      const candidate = byId.current.get(id);
      if (!candidate) continue;
      const footprint = footprintOf(candidate, scene, hulls.current);
      if (!footprint && candidate.asset.replaces.length === 0) continue;
      replacements.push(
        toReplacement(id, footprint, candidate.asset.replaces, candidate.asset.bounds),
      );
    }
    const key = replacements.map((r) => `${r.id}${r.footprint ? "+" : ""}`).join("|");
    if (key === publishedKey.current) return;
    publishedKey.current = key;
    useBuildingReplacementStore.getState().setReplacements(OWNER, replacements);
  };
  const publishRef = useRef(publish);
  publishRef.current = publish;

  // Unmounted while active (the map stays): give the buildings back.
  useEffect(
    () => () => {
      const store = useBuildingReplacementStore.getState();
      if (store.owners.has(OWNER)) store.setReplacements(OWNER, []);
      sceneRef.current?.dispose();
    },
    [],
  );

  // Camera conditions: tilted into the 3D view and close enough for landmarks.
  useMapStyleEffect(mapContext, (glMap) => {
    const sync = () =>
      setCameraReady(glMap.getPitch() > TILT_THRESHOLD && glMap.getZoom() >= MIN_ZOOM);
    sync();
    glMap.on("pitch", sync);
    glMap.on("zoom", sync);
    glMap.on("moveend", sync);
    return () => {
      glMap.off("pitch", sync);
      glMap.off("zoom", sync);
      glMap.off("moveend", sync);
    };
  });

  // Load three.js on first activation; release GPU resources after a while inactive.
  useEffect(() => {
    if (active) {
      const store = useBuildingReplacementStore.getState();
      if (!store.owners.has(OWNER)) store.setReplacements(OWNER, []);
      if (scene) return;
      let cancelled = false;
      void import("./web/scene").then(({ createLandmarkScene }) => {
        if (cancelled) return;
        setScene(
          createLandmarkScene({
            apiUrl,
            lighting: lightingOf(useSceneLightStore.getState().light),
            onUnsupported: () => setUnsupported(true),
            onFrame: (ids) => {
              drawn.current = ids;
            },
          }),
        );
      });
      return () => {
        cancelled = true;
      };
    }
    // Inactive: withdraw every replacement so the extruded buildings return.
    drawn.current = [];
    publishedKey.current = "";
    const store = useBuildingReplacementStore.getState();
    if (store.owners.has(OWNER)) store.setReplacements(OWNER, []);
    if (!scene) return;
    const timer = setTimeout(() => {
      scene.dispose();
      hulls.current.clear();
      setScene(null);
    }, RELEASE_AFTER_MS);
    return () => clearTimeout(timer);
  }, [active, scene, apiUrl]);

  // Keep the custom layer on the map while active, across style swaps. During
  // 3D navigation it sits above the route so models cover it where they stand
  // in front of it.
  useMapStyleEffect(
    mapContext,
    (glMap) => {
      if (!scene) return;
      const unsubscribe = subscribeStyleLoaded(glMap, () => {
        if (!glMap.getLayer(LAYER_ID)) {
          const slot = sceneSlot(useNavigationSceneStore.getState().active);
          addLayerInSlot(glMap, scene.layer, slot, SLOT_ORDER);
          // onRemove clears placement, and a moving map may never become idle.
          placement.current?.place();
        }
      });
      return () => {
        unsubscribe();
        if (glMap.getLayer(LAYER_ID)) glMap.removeLayer(LAYER_ID);
      };
    },
    { enabled: Boolean(scene && active), deps: [scene] },
  );

  useMapStyleEffect(
    mapContext,
    (glMap) => {
      moveLayerToSlot(glMap, LAYER_ID, sceneSlotNow, SLOT_ORDER);
    },
    { deps: [sceneSlotNow] },
  );

  // The shared scene light decides the light direction and colour, and night.
  useEffect(() => {
    if (!scene) return;
    scene.layer.setLighting(lightingOf(light));
    scene.layer.setNight(light.night);
  }, [scene, light]);

  // Adjust the resident scene without restarting catalogue work or disturbing its masks.
  const reduced = useReducedSceneDetail();
  const reducedRef = useRef(reduced);
  useEffect(() => {
    reducedRef.current = reduced;
    placement.current?.updateQuality();
  }, [reduced]);

  // Load the landmarks around the view and place the resident models.
  useEffect(() => {
    if (!map || !mapReady || !scene || !active) return;
    const probe = mapTerrainProbe(map);
    let candidates: Candidate[] = [];
    let detail = new Set<string>();
    let skippedForView = false;
    let pendingDetailZoom = Infinity;

    const wantsDetail = ({ asset }: Candidate, zoom: number) =>
      !reducedRef.current &&
      !!asset.models.detail &&
      zoom >= (asset.detailZoom ?? DEFAULT_DETAIL_ZOOM);

    const place = () => {
      const { zoom, area } = viewOf(map);
      const placed: PlacedModel[] = [];
      skippedForView = false;
      for (const candidate of candidates) {
        const { asset } = candidate;
        if (!eligible(asset, area, zoom)) {
          skippedForView = true;
          continue;
        }
        const model = scene.models.best(asset.id, wantsDetail(candidate, zoom) ? "detail" : "low");
        if (!model) continue;
        let ground = groundHeight(asset, footprintOf(candidate, scene, hulls.current), probe);
        if (ground === "pending") {
          const previous = grounds.current.get(asset.id);
          if (previous === undefined) continue;
          ground = previous;
        } else {
          grounds.current.set(asset.id, ground);
        }
        scene.models.touch(asset.id);
        placed.push({
          assetId: asset.id,
          model,
          anchor: asset.anchor,
          groundM: ground,
          elevationM: asset.elevationM,
          clipBelowGround: asset.elevationM < 0 && !probe.enabled(),
          receipts: candidate.receipts,
        });
      }
      scene.layer.setPlaced(placed);
      publishRef.current(placed.map((model) => model.assetId));
    };
    const onSourceData = (event: MapSourceDataEvent) => {
      if (event.sourceId === map.getTerrain()?.source) place();
    };
    // Heights sampled before terrain changed belong to another surface.
    const onTerrain = () => {
      grounds.current.clear();
      place();
    };

    const updateModels = (found?: Candidate[]) => {
      const { zoom, area } = viewOf(map);
      // A quality change can coincide with a brief zoom dip. Keep the last
      // catalogue selection until the next query, including its low meshes.
      const visible = (found ?? candidates).filter(({ asset }) => eligible(asset, area, zoom));
      const next = found ? visible : candidates;
      const upgrades = new Set(
        visible.filter((candidate) => wantsDetail(candidate, zoom)).map(({ asset }) => asset.id),
      );
      // Idle can restore placement before the scheduled refresh. Only a model
      // update can reconcile upgrades deferred during a change in quality.
      pendingDetailZoom = Infinity;
      if (!found && !reducedRef.current) {
        for (const { asset } of next) {
          if (!asset.models.detail || upgrades.has(asset.id)) continue;
          const threshold = Math.max(asset.minZoom, asset.detailZoom ?? DEFAULT_DETAIL_ZOOM);
          pendingDetailZoom = Math.min(pendingDetailZoom, threshold);
        }
      }
      // Catalogue cache hits retain the candidate objects. An unchanged order
      // and level of detail need no new queue entries, even for evicted models.
      if (
        next.length === candidates.length &&
        next.every(
          (item, i) =>
            item === candidates[i] && upgrades.has(item.asset.id) === detail.has(item.asset.id),
        )
      ) {
        if (!found || skippedForView) place();
        return;
      }
      for (const { asset } of next) {
        const previous = byId.current.get(asset.id)?.asset;
        if (previous === asset) continue;
        scene.models.discardSuperseded(asset.id, "low", asset.models.low);
        scene.models.discardSuperseded(asset.id, "detail", asset.models.detail);
        if (previous) {
          grounds.current.delete(asset.id);
          hulls.current.delete(asset.id);
          publishedKey.current = null;
        }
      }
      // A frame drawn before the catalogue changed still belongs to the old files.
      const current = new Map(next.map((candidate) => [candidate.asset.id, candidate]));
      drawn.current = drawn.current.filter((id) => current.get(id) === byId.current.get(id));
      byId.current = current;
      for (const id of grounds.current.keys())
        if (!byId.current.has(id)) grounds.current.delete(id);
      for (const id of hulls.current.keys()) if (!byId.current.has(id)) hulls.current.delete(id);
      scene.models.cancelExcept(new Set(byId.current.keys()), upgrades);
      next.forEach((candidate, index) => {
        const { asset } = candidate;
        const changed = candidate !== candidates[index];
        if (
          changed ||
          (detail.has(asset.id) && !upgrades.has(asset.id) && eligible(asset, area, zoom))
        )
          scene.models.request(asset.id, "low", asset.models.low, index);
        if (asset.models.detail && upgrades.has(asset.id) && (changed || !detail.has(asset.id)))
          scene.models.request(asset.id, "detail", asset.models.detail, index);
      });
      candidates = next;
      detail = upgrades;
      place();
    };

    // Reconsider deferred detail as well as placement before the catalogue
    // skips a repeat view. A moving map can remain busy indefinitely.
    const restorePlacement = () => {
      if (skippedForView || map.getZoom() >= pendingDetailZoom) updateModels();
    };
    placement.current = { place, updateQuality: updateModels };
    const stopModels = scene.models.onChange(place);
    const stopCatalogue = watchLandmarks(
      map,
      catalogue,
      updateModels,
      restorePlacement,
      () => useNavigationSceneStore.getState().active,
    );
    // Re-ground as terrain tiles arrive; a coarse parent tile is replaced by the exact one.
    map.on("sourcedata", onSourceData);
    map.on("terrain", onTerrain);
    map.on("idle", place);
    return () => {
      placement.current = null;
      stopCatalogue();
      stopModels();
      scene.models.cancelExcept(new Set());
      map.off("sourcedata", onSourceData);
      map.off("terrain", onTerrain);
      map.off("idle", place);
    };
  }, [map, mapReady, scene, active, catalogue]);

  // Models swallow clicks (no pin under a model) and open the replaced building.
  useEffect(() => {
    // While navigating, models are scenery: a tap goes to the map as usual.
    if (!map || !mapReady || !scene || !active || navigating) return;
    const unregister = registerCustomMapHitTester(
      map,
      OWNER,
      (point) => scene.layer.pick(point) !== null && !markerAbove(map, point),
    );
    const onClick = (event: MapMouseEvent) => {
      if (getMapClickOwner(event) !== "custom-content") return;
      const id = scene.layer.pick(event.point);
      const asset = id ? byId.current.get(id)?.asset : undefined;
      const osm = asset?.replaces[0];
      if (!asset || !osm) return;
      usePlaceStore.getState().setSelectedPlace(
        createPlace({
          primaryScheme: "osm",
          ids: { osm, ...(asset.wikidata ? { wikidata: asset.wikidata } : {}) },
          name: asset.name,
          address: "",
          coordinates: asset.anchor,
        }),
      );
      useSidebarStore.getState().openSidebar(PANEL.PLACE);
    };
    map.on("click", onClick);
    return () => {
      unregister();
      map.off("click", onClick);
    };
  }, [map, mapReady, scene, active, navigating]);

  // The shared pipeline owns the cursor; overlays with rendered hits rank above.
  useMapOverlayInteraction({
    id: OWNER,
    layerIds: [LAYER_ID],
    priority: 0,
    enabled: !!map && mapReady && !!scene && active,
    hitTest: (point) =>
      !!map && !!scene && scene.layer.pick(point) !== null && !markerAbove(map, point),
  });

  const attributionOptions = useMemo(
    () => ({
      resolveCustomContributors: (): Attribution[] =>
        drawn.current.flatMap((id) => byId.current.get(id)?.receipts ?? []),
    }),
    [],
  );
  useRenderedMapAttributions(OWNER, [], active && !!scene, attributionOptions);

  return null;
}
