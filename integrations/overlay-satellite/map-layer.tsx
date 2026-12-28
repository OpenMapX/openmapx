"use client";

import { useOverlayExclusion } from "@openmapx/core";
import type * as maplibregl from "maplibre-gl";
import { useCallback, useEffect, useRef } from "react";
import { addLayerInSlot, removeSlottedLayers } from "@/integration-api/map/layerStack";
import { useMap } from "@/integration-api/map/MapContext";
import { subscribeStyleLoaded } from "@/integration-api/map/styleLoadedSync";
import { useMapStyleEffect } from "@/integration-api/map/useMapStyleEffect";
import { useSlottedLayersCleanup } from "@/integration-api/map/useSlottedLayersCleanup";
import { addAttributedRasterSource } from "@/integration-api/overlay/rasterMapContribution";
import { useContributorResolver } from "@/integration-api/overlay/useContributorResolver";
import { useRasterMapAttributions } from "@/integration-api/overlay/useRasterMapAttributions";
import { useEnv } from "@/integration-api/runtime/EnvProvider";
import { type Capabilities, GIBS_LAYERS, shownDate, useSatelliteStore } from "./store";

const SOURCE_ID = "openmapx-satellite-gibs-source";
const LAYER_ID = "openmapx-satellite-gibs-layer";

function getLayerDef(id: string) {
  return GIBS_LAYERS.find((l) => l.id === id) ?? GIBS_LAYERS[0];
}

export function SatelliteLayer() {
  const mapContext = useMap();
  const { mapRef, mapReady } = mapContext;
  useSlottedLayersCleanup(mapRef, () => ({ layerIds: [LAYER_ID], sourceIds: [SOURCE_ID] }));
  const env = useEnv();
  const layerVisible = useSatelliteStore((s) => s.layerVisible);
  const resolve = useContributorResolver();
  const credits = resolve({ sourceIds: ["nasa-gibs"] });
  useRasterMapAttributions(
    "satellite",
    [{ sourceId: SOURCE_ID, layerId: LAYER_ID, contributors: credits }],
    layerVisible,
  );
  const activeLayer = useSatelliteStore((s) => s.activeLayer);
  const date = useSatelliteStore((s) => shownDate(s.date, s.capabilities?.[s.activeLayer]));
  const opacity = useSatelliteStore((s) => s.opacity);

  const setCapabilities = useSatelliteStore((s) => s.setCapabilities);

  useOverlayExclusion("satellite", layerVisible);

  const prevKeyRef = useRef("");
  const fetchedRef = useRef(false);

  // Fetch WMTS capabilities (date ranges per layer)
  const fetchCapabilities = useCallback(async () => {
    if (fetchedRef.current) return;
    fetchedRef.current = true;

    try {
      const res = await fetch(`${env.apiUrl}/api/integrations/overlay-satellite/capabilities`);
      if (!res.ok) return;
      setCapabilities((await res.json()) as Capabilities);
    } catch {
      // silent — capabilities unavailable, keep defaults
    }
  }, [env.apiUrl, setCapabilities]);

  useEffect(() => {
    if (!layerVisible) {
      fetchedRef.current = false;
      return;
    }
    fetchCapabilities();
  }, [layerVisible, fetchCapabilities]);

  // Manage map source + layer
  useMapStyleEffect(
    mapContext,
    (map) => {
      if (!layerVisible) {
        removeSlottedLayers(map, [LAYER_ID], [SOURCE_ID]);
        prevKeyRef.current = "";
        return;
      }

      const def = getLayerDef(activeLayer);
      const tileUrl = `${env.apiUrl}/api/integrations/overlay-satellite/tiles/${def.id}/${date}/{z}/{y}/{x}`;
      const key = `${def.id}:${date}`;

      const buildLayer = () => {
        if (prevKeyRef.current !== key) {
          const prevLayerId = prevKeyRef.current.split(":")[0];
          prevKeyRef.current = key;
          const existing = map.getSource(SOURCE_ID);
          if (existing && prevLayerId === def.id) {
            // Only the date changed: swap tile URLs in place so the current
            // imagery stays visible until the new date's tiles arrive. `setTiles`
            // lives on RasterTileSource, not the Source base type.
            (existing as maplibregl.RasterTileSource).setTiles([tileUrl]);
            map.triggerRepaint();
          } else if (prevLayerId && prevLayerId !== def.id) {
            // Another product can differ in max zoom, so rebuild the source.
            removeSlottedLayers(map, [LAYER_ID], [SOURCE_ID]);
          }
        }

        if (!map.getSource(SOURCE_ID)) {
          addAttributedRasterSource(
            map,
            SOURCE_ID,
            {
              type: "raster",
              tiles: [tileUrl],
              tileSize: 256,
              maxzoom: def.maxZoom,
            },
            resolve({ sourceIds: ["nasa-gibs"] }),
          );
        }

        if (!map.getLayer(LAYER_ID)) {
          addLayerInSlot(
            map,
            {
              id: LAYER_ID,
              type: "raster",
              source: SOURCE_ID,
              paint: { "raster-opacity": opacity, "raster-fade-duration": 0 },
            },
            "raster-overlays",
            0,
          );
          map.triggerRepaint();
        }
      };

      return subscribeStyleLoaded(map, buildLayer);
    },
    { deps: [layerVisible, activeLayer, date, opacity, env.apiUrl, resolve] },
  );

  // Update opacity without rebuilding source
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady || !layerVisible) return;
    if (map.getLayer(LAYER_ID)) {
      map.setPaintProperty(LAYER_ID, "raster-opacity", opacity);
    }
  }, [mapRef, mapReady, layerVisible, opacity]);

  return null;
}
