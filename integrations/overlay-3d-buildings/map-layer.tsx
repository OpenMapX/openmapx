"use client";

import {
  allReplacements,
  type BuildingReplacement,
  runOverlayTransaction,
  useBuildingReplacementStore,
  useNavigationStore,
  useOverlayExclusion,
  useSettingsStore,
} from "@openmapx/core";
import type * as maplibregl from "maplibre-gl";
import { useEffect, useRef } from "react";
import { addLayerInSlot, moveLayerToSlot } from "@/integration-api/map/layerStack";
import { useMap } from "@/integration-api/map/MapContext";
import {
  sceneSlot,
  useNavigationSceneStore,
  useSceneSlot,
} from "@/integration-api/map/navigationScene";
import { useReducedSceneDetail } from "@/integration-api/map/sceneQuality";
import { subscribeStyleLoaded } from "@/integration-api/map/styleLoadedSync";
import { useMapStyleEffect } from "@/integration-api/map/useMapStyleEffect";
import {
  buildingExtrusionColor,
  CLOSE_OPACITY,
  CONTACT_LAYER_ID,
  CRUISE_BASE,
  CRUISE_HEIGHT,
  CRUISE_OPACITY,
  contactShadowPaint,
  EXTRUSION_BASE,
  EXTRUSION_COLOR,
  EXTRUSION_HEIGHT,
  findBuildingRoofColor,
  findBuildingSourceReference,
  SKYLINE_FILTER,
  SKYLINE_OPACITY,
  STREET_ZOOM,
  WALL_SHADE,
  wallShadePaint,
} from "./building-style";
import manifest from "./manifest.json";
import {
  addMaskedSource,
  ensureMaskProtocol,
  isMaskable,
  type LiveBuildingSource,
  MASKED_SOURCE_ID,
  MASKED_TEMPLATE,
  readLiveBuildingSource,
} from "./masked-source";
import { BUILDING_TILT_THRESHOLD as TILT_THRESHOLD, useBuildingsStore } from "./store";

const LAYER_ID = "openmapx-3d-buildings";
const SKYLINE_ID = "openmapx-3d-skyline";
const SKYLINE_ZOOM = manifest.frontend.overlay.minZoom;
const CRUISE_ID = "openmapx-3d-cruise";
const EXTRUSIONS = [LAYER_ID, SKYLINE_ID, CRUISE_ID];
const WALL_SHADE_PROPERTY = "fill-extrusion-ambient-occlusion-wall-intensity";
const AUTO_PITCH = 45;

function prefersReducedMotion(): boolean {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}

function moveToPitch(map: maplibregl.Map, pitch: number, duration: number): void {
  if (prefersReducedMotion()) {
    map.jumpTo({ pitch }, { programmatic: true });
    return;
  }
  map.easeTo({ pitch, duration }, { programmatic: true });
}

type BuildingSourceReference = NonNullable<ReturnType<typeof findBuildingSourceReference>>;

const EXTRUSION_ORDER = 5;
const CONTACT_ORDER = 4.5;

/**
 * Only one opaque range can draw. The two street variants have matching
 * layout, filter and zoom bounds so MapLibre can share their geometry.
 * Avoid maxzoom here: workers can omit a foreground tile at high pitch.
 */
function addExtrusions(
  map: maplibregl.Map,
  basemap: BuildingSourceReference,
  showScenery: boolean,
): void {
  const driving = currentSceneSlot() === "scene-3d";
  const source = map.getSource(MASKED_SOURCE_ID) ? MASKED_SOURCE_ID : basemap.source;
  const color = buildingExtrusionColor(findBuildingRoofColor(map, basemap) ?? EXTRUSION_COLOR);
  for (const id of EXTRUSIONS) {
    if (map.getLayer(id)) continue;
    const skyline = id === SKYLINE_ID;
    const cruise = id === CRUISE_ID;
    const hidden = (skyline && !showScenery) || (cruise && !driving);
    const layer: maplibregl.FillExtrusionLayerSpecification = {
      id,
      type: "fill-extrusion",
      source,
      "source-layer": basemap.sourceLayer,
      minzoom: skyline ? SKYLINE_ZOOM : STREET_ZOOM,
      filter: skyline ? SKYLINE_FILTER : ["!=", ["get", "hide_3d"], true],
      layout: { visibility: hidden ? "none" : extrusionVisibility(map) },
      paint: {
        "fill-extrusion-color": color,
        "fill-extrusion-height": cruise ? CRUISE_HEIGHT : EXTRUSION_HEIGHT,
        "fill-extrusion-base": cruise ? CRUISE_BASE : EXTRUSION_BASE,
        "fill-extrusion-opacity": skyline
          ? SKYLINE_OPACITY
          : cruise
            ? CRUISE_OPACITY
            : driving
              ? CLOSE_OPACITY
              : 1,
        "fill-extrusion-opacity-transition": { duration: 0, delay: 0 },
        "fill-extrusion-vertical-gradient": true,
        ...wallShadePaint(showScenery && !cruise ? WALL_SHADE : 0),
      },
    };
    addLayerInSlot(map, layer, skyline ? "area-overlays" : currentSceneSlot(), EXTRUSION_ORDER);
  }
}

/** Above the route during 3D navigation, with the other area overlays otherwise. */
function currentSceneSlot() {
  return sceneSlot(useNavigationSceneStore.getState().active);
}

/** The soft ground rim under the extrusions, always on the basemap's own buildings. */
function addContactLayer(map: maplibregl.Map, basemap: BuildingSourceReference): void {
  const layer: maplibregl.LineLayerSpecification = {
    id: CONTACT_LAYER_ID,
    type: "line",
    source: basemap.source,
    "source-layer": basemap.sourceLayer,
    minzoom: STREET_ZOOM,
    filter: ["!=", ["get", "hide_3d"], true],
    layout: { visibility: extrusionVisibility(map) },
    paint: contactShadowPaint(findBuildingRoofColor(map, basemap), STREET_ZOOM),
  };
  addLayerInSlot(map, layer, currentSceneSlot(), CONTACT_ORDER);
}

function extrusionVisibility(map: maplibregl.Map): "visible" | "none" {
  return useBuildingsStore.getState().layerVisible && map.getPitch() > TILT_THRESHOLD
    ? "visible"
    : "none";
}

/** Trip modes that take the 3D navigation view; others always navigate flat. */
function drivesIn3d(mode: string): boolean {
  return mode === "driving" || mode === "motorcycle";
}

const replacementKey = ({ id, bbox, featureIds, footprint }: BuildingReplacement) =>
  JSON.stringify([id, bbox, featureIds, footprint?.coordinates]);

export function BuildingExtrusionLayer() {
  const mapContext = useMap();
  const { mapRef, mapReady } = mapContext;
  const layerVisible = useBuildingsStore((s) => s.layerVisible);
  useOverlayExclusion("3d-buildings", layerVisible);

  const prevVisibleRef = useRef(false);
  const wasTiltedRef = useRef(false);
  const currentMap = mapRef.current;
  const slot = useSceneSlot();
  const navigating = useNavigationStore((s) => s.status !== "idle");
  const reduced = useReducedSceneDetail();
  // The skyline and the wall shade are for looking around. Navigation and
  // devices that cannot keep up do without them.
  const showScenery = slot === "area-overlays" && !navigating && !reduced;

  // 3D navigation lifts the buildings above the route, so they cover it where
  // they stand in front of it; layers added later read the slot themselves.
  useMapStyleEffect(
    mapContext,
    (map) => {
      moveLayerToSlot(map, CONTACT_LAYER_ID, slot, CONTACT_ORDER);
      moveLayerToSlot(map, LAYER_ID, slot, EXTRUSION_ORDER);
      moveLayerToSlot(map, CRUISE_ID, slot, EXTRUSION_ORDER);
      if (map.getLayer(LAYER_ID)) {
        map.setPaintProperty(
          LAYER_ID,
          "fill-extrusion-opacity",
          slot === "scene-3d" ? CLOSE_OPACITY : 1,
        );
      }
    },
    { deps: [slot] },
  );

  useEffect(() => {
    const sync = () => {
      const nav = useNavigationStore.getState();
      const show3d = useSettingsStore.getState().navigation3d && drivesIn3d(nav.mode);
      useBuildingsStore.getState().syncNavigation(nav.status !== "idle", { show3d });
    };
    sync();
    return useNavigationStore.subscribe(sync);
  }, []);

  // The driver's own 3D view choice during a driving trip is remembered for the
  // next one. Automation (trip start, camera tilt) does not bump userRevision,
  // so only the driver's toggles are written.
  useEffect(
    () =>
      useBuildingsStore.subscribe((state, previous) => {
        if (state.layerVisible === previous.layerVisible) return;
        if (state.userRevision === previous.userRevision) return;
        const nav = useNavigationStore.getState();
        if (nav.status === "idle" || !drivesIn3d(nav.mode)) return;
        useSettingsStore.getState().setNavigation3d(state.layerVisible);
      }),
    [],
  );

  useMapStyleEffect(
    mapContext,
    (map) => {
      // An active selection needs a tilted camera to show geometry. The
      // selection itself remains authoritative when a user turns 3D off.
      const syncVisibility = () => {
        const active = extrusionVisibility(map);
        for (const id of [LAYER_ID, CONTACT_LAYER_ID, SKYLINE_ID, CRUISE_ID]) {
          const hidden =
            (id === SKYLINE_ID && !showScenery) || (id === CRUISE_ID && slot !== "scene-3d");
          const visibility = hidden ? "none" : active;
          if (map.getLayer(id) && map.getLayoutProperty(id, "visibility") !== visibility) {
            map.setLayoutProperty(id, "visibility", visibility);
          }
        }
        const shade = showScenery ? WALL_SHADE : 0;
        if (map.getLayer(LAYER_ID) && map.getPaintProperty(LAYER_ID, WALL_SHADE_PROPERTY) !== shade)
          map.setPaintProperty(LAYER_ID, WALL_SHADE_PROPERTY, shade);
      };

      const syncLayer = () => {
        // styledata also fires for unrelated paint changes. Avoid serializing
        // the entire basemap unless an owned layer needs installing.
        if (map.getLayer(CONTACT_LAYER_ID) && EXTRUSIONS.every((id) => map.getLayer(id))) {
          syncVisibility();
          return;
        }
        const buildingSource = findBuildingSourceReference(map);
        if (!buildingSource) return;

        if (!map.getLayer(CONTACT_LAYER_ID)) addContactLayer(map, buildingSource);
        addExtrusions(map, buildingSource, showScenery);
        syncVisibility();
      };

      // Hiding an existing layer must not wait for unrelated tiles to finish.
      syncVisibility();
      const unsubscribe = subscribeStyleLoaded(map, syncLayer);
      map.on("pitch", syncVisibility);
      map.on("pitchend", syncVisibility);
      return () => {
        unsubscribe();
        map.off("pitch", syncVisibility);
        map.off("pitchend", syncVisibility);
      };
    },
    // Reconcile selection changes immediately; callbacks read the latest store.
    { deps: [layerVisible, showScenery, slot] },
  );

  // Buildings that drawn models replace (published to the core store) are cut
  // out of a masked copy of the basemap's building tiles. The masked source is
  // used from the first registered owner for the rest of the session, so the
  // layer is swapped once, not every time a model appears or disappears.
  useMapStyleEffect(mapContext, (map) => {
    const store = useBuildingReplacementStore;
    let live: LiveBuildingSource | null = null;
    let basemap: BuildingSourceReference | null = null;
    let previous = new Set<string>();
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;

    const refreshAvailability = () => {
      basemap = findBuildingSourceReference(map);
      live = basemap ? readLiveBuildingSource(map, basemap.source, basemap.sourceLayer) : null;
      store.getState().setMaskingAvailable(isMaskable(live, document.baseURI));
    };

    const ensureMasked = () => {
      const state = store.getState();
      if (!state.maskingAvailable || state.owners.size === 0 || !live || !basemap) return;
      const layer = map.getLayer(LAYER_ID) as { source?: string } | undefined;
      if (!layer || layer.source === MASKED_SOURCE_ID) return;
      const maskedFrom = live;
      ensureMaskProtocol(() => ({
        source: maskedFrom,
        replacements: allReplacements(store.getState()),
      }));
      addMaskedSource(map, maskedFrom);
      const visible = map.getLayoutProperty(SKYLINE_ID, "visibility") === "visible";
      for (const id of EXTRUSIONS) {
        if (map.getLayer(id)) map.removeLayer(id);
      }
      addExtrusions(map, basemap, visible);
    };

    const reloadMaskedTiles = () => {
      const current = new Set(allReplacements(store.getState()).map(replacementKey));
      const changed =
        current.size !== previous.size || [...current].some((key) => !previous.has(key));
      previous = current;
      const source = map.getSource(MASKED_SOURCE_ID) as
        | { setTiles?: (tiles: string[]) => void }
        | undefined;
      if (!source || !changed) return;
      // A new template makes MapLibre fetch every masked tile through the
      // protocol again; `refreshTiles` answers overzoomed tiles from data it
      // already holds. Tiles no replacement touches come back unchanged from
      // the protocol's raw-tile cache, so the reload is cheap.
      source.setTiles?.([`${MASKED_TEMPLATE}?r=${store.getState().revision}`]);
    };

    const onSourceData = (event: { sourceId?: string; sourceDataType?: string }) => {
      if (event.sourceDataType !== "metadata") return;
      if (basemap && event.sourceId !== basemap.source) return;
      refreshAvailability();
      ensureMasked();
    };
    const onStyleLoading = () => store.getState().setMaskingAvailable(false);

    refreshAvailability();
    ensureMasked();
    const unsubscribe = store.subscribe((state, before) => {
      if (state.owners !== before.owners || state.maskingAvailable !== before.maskingAvailable)
        ensureMasked();
      if (state.revision !== before.revision) {
        clearTimeout(refreshTimer);
        refreshTimer = setTimeout(reloadMaskedTiles, 150);
      }
    });
    map.on("sourcedata", onSourceData);
    map.on("styledataloading", onStyleLoading);
    return () => {
      unsubscribe();
      clearTimeout(refreshTimer);
      map.off("sourcedata", onSourceData);
      map.off("styledataloading", onStyleLoading);
    };
  });

  // Selecting 3D from the layer catalog also provides a useful camera angle.
  // Turning the layer off does not change a camera angle chosen by the user.
  useMapStyleEffect(
    mapContext,
    (map) => {
      // While navigating, the navigation camera owns the pitch.
      if (
        layerVisible &&
        !prevVisibleRef.current &&
        useNavigationStore.getState().status === "idle"
      ) {
        if (map.getPitch() <= TILT_THRESHOLD) {
          moveToPitch(map, AUTO_PITCH, 800);
        }
      }

      prevVisibleRef.current = layerVisible;
    },
    { deps: [layerVisible] },
  );

  useEffect(() => {
    const map = currentMap;
    if (!map || !mapReady) return;
    const syncViewState = () => {
      const tilted = map.getPitch() > TILT_THRESHOLD;
      const state = useBuildingsStore.getState();
      if (useNavigationStore.getState().status !== "idle") {
        wasTiltedRef.current = tilted;
        return;
      }
      if (!tilted && state.cameraAutoEnableBlocked) state.setCameraAutoEnableBlocked(false);
      if (tilted === wasTiltedRef.current) return;
      wasTiltedRef.current = tilted;
      if (tilted && state.cameraAutoEnableBlocked) return;
      if (state.layerVisible === tilted) return;
      runOverlayTransaction(
        "3d-buildings",
        { panelOpen: tilted },
        { kind: "automation", owner: "3d-buildings-camera" },
      );
    };
    // An initial pitched camera may come from a saved view or deep link.
    // Only camera tilt transitions auto-select 3D; ordinary map movements
    // must not undo an explicit off choice while the camera stays tilted.
    if (map.getPitch() > TILT_THRESHOLD || wasTiltedRef.current) syncViewState();
    map.on("pitch", syncViewState);
    map.on("pitchend", syncViewState);
    return () => {
      map.off("pitch", syncViewState);
      map.off("pitchend", syncViewState);
    };
  }, [mapReady, currentMap]);

  return null;
}
