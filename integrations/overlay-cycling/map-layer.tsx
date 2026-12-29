"use client";

import { runOverlayTransaction, useDirectionsStore, useOverlayExclusion } from "@openmapx/core";
import type * as maplibregl from "maplibre-gl";
import { useEffect, useRef } from "react";
import {
  CYCLING_COLORS,
  CYCLING_LAYER_IDS,
  CYCLING_MIN_ZOOM,
  CYCLING_POI_SOURCE_LAYER,
  CYCLING_SOURCE_LAYER,
} from "@/integration-api/map/cyclingConfig";
import { labelPaint, useDarkMap } from "@/integration-api/map/labelPaint";
import { addLayerInSlot } from "@/integration-api/map/layerStack";
import { setLayerVisibility } from "@/integration-api/map/layerStyleUtils";
import { useMap } from "@/integration-api/map/MapContext";
import type { SlottedLayer } from "@/integration-api/map/mapLayerGroup";
import { subscribeStyleLoaded } from "@/integration-api/map/styleLoadedSync";
import { useMapOverlayInteraction } from "@/integration-api/map/useMapOverlayInteraction";
import { useSlottedLayersCleanup } from "@/integration-api/map/useSlottedLayersCleanup";
import { useCyclingStore } from "./store";

/** The basemap source whose tiles carry `sourceLayer`, or null when the style has none. */
export function findBasemapSource(map: maplibregl.Map, sourceLayer: string): string | null {
  if (typeof map.getLayersOrder === "function" && typeof map.getLayer === "function") {
    for (const id of map.getLayersOrder()) {
      const layer = map.getLayer(id) as
        | { source?: unknown; sourceLayer?: unknown; "source-layer"?: unknown }
        | undefined;
      if (!layer || typeof layer.source !== "string") continue;
      const layerSourceLayer = layer.sourceLayer ?? layer["source-layer"];
      if (layerSourceLayer === sourceLayer) return layer.source;
    }
    return null;
  }

  const layers = map.getStyle()?.layers;
  if (!layers) return null;

  for (const layer of layers) {
    if (!("source" in layer) || !("source-layer" in layer)) continue;
    if (layer["source-layer"] === sourceLayer && typeof layer.source === "string") {
      return layer.source;
    }
  }

  return null;
}

/** Classes of the basemap's transportation layer that cars share with bikes. */
const ROAD_CLASSES = ["primary", "secondary", "tertiary", "minor", "service"];

/**
 * Cycle infrastructure drawn from the basemap's transportation layer. Beside
 * OpenStreetMap's `bicycle` tag its tiles say nothing about cycling, so lanes and
 * bicycle streets cannot be told apart from other roads signed for bikes.
 */
function routeLayers(source: string): SlottedLayer[] {
  return [
    // Cycleways, and paths and tracks signed for bikes, most of them shared with pedestrians
    {
      id: CYCLING_LAYER_IDS.paths,
      type: "line",
      source,
      "source-layer": CYCLING_SOURCE_LAYER,
      minzoom: CYCLING_MIN_ZOOM,
      filter: [
        "all",
        ["in", ["get", "class"], ["literal", ["path", "track"]]],
        ["any", ["==", ["get", "subclass"], "cycleway"], ["==", ["get", "bicycle"], "designated"]],
      ],
      paint: {
        "line-color": CYCLING_COLORS.path,
        "line-opacity": 0.85,
        "line-width": ["interpolate", ["linear"], ["zoom"], CYCLING_MIN_ZOOM, 1.5, 14, 3, 18, 5],
      },
      layout: {
        "line-cap": "round",
        "line-join": "round",
      },
      slot: "overlay-lines",
      order: 0,
    },
    // Roads signed for bikes
    {
      id: CYCLING_LAYER_IDS.roads,
      type: "line",
      source,
      "source-layer": CYCLING_SOURCE_LAYER,
      minzoom: 12,
      filter: [
        "all",
        ["in", ["get", "class"], ["literal", ROAD_CLASSES]],
        ["==", ["get", "bicycle"], "designated"],
      ],
      paint: {
        "line-color": CYCLING_COLORS.road,
        "line-opacity": 0.8,
        "line-width": ["interpolate", ["linear"], ["zoom"], 12, 1.5, 14, 3, 18, 4],
        "line-dasharray": [2, 1],
      },
      layout: {
        "line-cap": "butt",
        "line-join": "round",
      },
      slot: "overlay-lines",
      order: 1,
    },
    // Roads and paths where cycling is explicitly allowed
    {
      id: CYCLING_LAYER_IDS.permitted,
      type: "line",
      source,
      "source-layer": CYCLING_SOURCE_LAYER,
      minzoom: 14,
      filter: [
        "all",
        ["in", ["get", "class"], ["literal", ["path", "track", ...ROAD_CLASSES]]],
        ["!=", ["get", "subclass"], "cycleway"],
        ["==", ["get", "bicycle"], "yes"],
      ],
      paint: {
        "line-color": CYCLING_COLORS.permitted,
        "line-opacity": 0.7,
        "line-width": ["interpolate", ["linear"], ["zoom"], 14, 1.5, 18, 3],
        "line-dasharray": [3, 1.5, 1, 1.5],
      },
      layout: {
        "line-cap": "butt",
        "line-join": "round",
      },
      slot: "overlay-lines",
      order: 2,
    },
  ];
}

/** Bike parking, shops and their labels drawn from the basemap's POI layer. */
function poiLayers(source: string, dark: boolean): SlottedLayer[] {
  return [
    // Bike parking
    {
      id: CYCLING_LAYER_IDS.parking,
      type: "circle",
      source,
      "source-layer": CYCLING_POI_SOURCE_LAYER,
      minzoom: 14,
      filter: ["==", ["get", "subclass"], "bicycle_parking"],
      paint: {
        "circle-color": CYCLING_COLORS.parking,
        "circle-radius": ["interpolate", ["linear"], ["zoom"], 14, 3, 18, 6],
        "circle-opacity": 0.85,
        "circle-stroke-width": 1.5,
        "circle-stroke-color": "#ffffff",
      },
      slot: "overlay-points",
      order: 9,
    },
    // Bike shops + repair stations + rental
    {
      id: CYCLING_LAYER_IDS.shops,
      type: "circle",
      source,
      "source-layer": CYCLING_POI_SOURCE_LAYER,
      minzoom: 16,
      filter: [
        "in",
        ["get", "subclass"],
        ["literal", ["bicycle", "bicycle_rental", "bicycle_repair_station"]],
      ],
      paint: {
        "circle-color": [
          "match",
          ["get", "subclass"],
          "bicycle",
          CYCLING_COLORS.shop,
          "bicycle_repair_station",
          CYCLING_COLORS.repair,
          "bicycle_rental",
          CYCLING_COLORS.rental,
          CYCLING_COLORS.shop,
        ],
        "circle-radius": ["interpolate", ["linear"], ["zoom"], 16, 4, 18, 7],
        "circle-opacity": 0.9,
        "circle-stroke-width": 1.5,
        "circle-stroke-color": "#ffffff",
      },
      slot: "overlay-points",
      order: 10,
    },
    // POI labels
    {
      id: CYCLING_LAYER_IDS.labels,
      type: "symbol",
      source,
      "source-layer": CYCLING_POI_SOURCE_LAYER,
      minzoom: 16,
      filter: [
        "in",
        ["get", "subclass"],
        ["literal", ["bicycle_parking", "bicycle", "bicycle_rental", "bicycle_repair_station"]],
      ],
      layout: {
        "text-field": ["get", "name"],
        "text-size": 11,
        "text-offset": [0, 1.2],
        "text-anchor": "top",
        "text-optional": true,
        "text-max-width": 8,
      },
      paint: labelPaint(dark),
      slot: "overlay-markers",
      order: 2,
    },
  ];
}

const ROUTE_LAYER_IDS = [
  CYCLING_LAYER_IDS.paths,
  CYCLING_LAYER_IDS.roads,
  CYCLING_LAYER_IDS.permitted,
];
const POI_LAYER_IDS = [
  CYCLING_LAYER_IDS.parking,
  CYCLING_LAYER_IDS.shops,
  CYCLING_LAYER_IDS.labels,
];

/**
 * Add whichever of these layers are missing, reading from the basemap source
 * that carries `sourceLayer`. The layers share the basemap's vector source, so
 * they cannot be a layer group: tearing one down would remove the basemap's
 * source with it. Skipping the lookup once every layer is present avoids
 * scanning the style unnecessarily.
 */
function addMissingLayers(
  map: maplibregl.Map,
  layerIds: readonly string[],
  sourceLayer: string,
  build: (source: string) => SlottedLayer[],
): void {
  if (layerIds.every((id) => map.getLayer(id))) return;
  const source = findBasemapSource(map, sourceLayer);
  if (!source) return;
  for (const { slot, order, ...spec } of build(source)) {
    if (!map.getLayer(spec.id)) {
      addLayerInSlot(map, spec as maplibregl.AddLayerObject, slot, order ?? 0);
    }
  }
}

const CYCLING_AUTOMATION_ORIGIN = { kind: "automation", owner: "cycling" } as const;

export function CyclingLayer() {
  const { mapRef, mapReady } = useMap();
  // Read when a replaced style adds the layers again, from an effect that need not rerun.
  const darkRef = useRef(false);
  darkRef.current = useDarkMap();
  // The basemap owns the sources these layers read from.
  useSlottedLayersCleanup(mapRef, () => ({ layerIds: [...POI_LAYER_IDS, ...ROUTE_LAYER_IDS] }));
  const layerVisible = useCyclingStore((s) => s.layerVisible);
  useOverlayExclusion("cycling", layerVisible);
  const directionsMode = useDirectionsStore((s) => s.mode);
  const directionsOpen = useDirectionsStore((s) => s.isOpen);
  const prevModeRef = useRef(directionsMode);

  // Auto-enable cycling overlay when user enters cycling directions mode. This
  // runs its writes through runOverlayTransaction, tagged as its own
  // contextual-automation owner, so a userRevision bump never mistakes this
  // for a user toggle: the same reason ContextualOverlays does for the
  // overlays it drives.
  useEffect(() => {
    const prev = prevModeRef.current;
    prevModeRef.current = directionsMode;

    if (!directionsOpen) {
      const store = useCyclingStore.getState();
      if (store.autoEnabled && store.panelOpen) {
        runOverlayTransaction("cycling", { panelOpen: false }, CYCLING_AUTOMATION_ORIGIN);
      }
      return;
    }

    if (directionsMode === "cycling" && prev !== "cycling") {
      const store = useCyclingStore.getState();
      if (!store.panelOpen) {
        runOverlayTransaction("cycling", { panelOpen: true }, CYCLING_AUTOMATION_ORIGIN);
        store.setAutoEnabled(true);
      }
    } else if (directionsMode !== "cycling" && prev === "cycling") {
      const store = useCyclingStore.getState();
      if (store.autoEnabled) {
        runOverlayTransaction("cycling", { panelOpen: false }, CYCLING_AUTOMATION_ORIGIN);
      }
    }
  }, [directionsMode, directionsOpen]);

  // Hiding only turns the layers invisible; showing them again re-adds any that a
  // style replacement removed in the meantime.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;

    for (const layerId of Object.values(CYCLING_LAYER_IDS)) {
      setLayerVisibility(map, layerId, layerVisible);
    }
    if (!layerVisible) return;

    return subscribeStyleLoaded(map, () => {
      addMissingLayers(map, ROUTE_LAYER_IDS, CYCLING_SOURCE_LAYER, routeLayers);
      addMissingLayers(map, POI_LAYER_IDS, CYCLING_POI_SOURCE_LAYER, (source) =>
        poiLayers(source, darkRef.current),
      );
    });
  }, [mapReady, mapRef, layerVisible]);

  // The POIs open through the basemap POI click handling; this only shows they can be clicked.
  useMapOverlayInteraction({
    id: "overlay-cycling-pois",
    layerIds: [CYCLING_LAYER_IDS.parking, CYCLING_LAYER_IDS.shops],
    priority: 50,
    enabled: layerVisible,
  });

  return null;
}
