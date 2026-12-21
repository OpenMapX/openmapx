"use client";

import type { MapLayer } from "@openmapx/core";
import { useLayerStore } from "@openmapx/core";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import type { LayerSpecification } from "maplibre-gl";
import { addLayerInSlot, removeSlottedLayers } from "@/integration-api/map/layerStack";
import { setLayerVisibility } from "@/integration-api/map/layerStyleUtils";
import { useMap } from "@/integration-api/map/MapContext";
import { subscribeStyleLoaded } from "@/integration-api/map/styleLoadedSync";
import { useMapStyleEffect } from "@/integration-api/map/useMapStyleEffect";
import { addAttributedRasterSource } from "@/integration-api/overlay/rasterMapContribution";
import { useRasterMapAttributions } from "@/integration-api/overlay/useRasterMapAttributions";

type RasterPaint = Extract<LayerSpecification, { type: "raster" }>["paint"];

interface RasterBaseLayerProps {
  sourceId: string;
  layerId: string;
  tiles: string[];
  activeWhen: MapLayer;
  tileSize?: number;
  maxzoom?: number;
  bounds?: [number, number, number, number];
  /**
   * Capture the supplier at tile acquisition and credit retained painted tiles.
   */
  attributions: Attribution[];
  /** HTTP producer supplies the canonical receipt with each tile response. */
  receiptMode?: "uniform" | "response";
  paint?: RasterPaint;
}

export function RasterBaseLayer({
  sourceId,
  layerId,
  tiles,
  activeWhen,
  tileSize = 256,
  maxzoom = 20,
  bounds,
  attributions,
  receiptMode = "uniform",
  paint,
}: RasterBaseLayerProps) {
  const mapContext = useMap();
  const activeLayer = useLayerStore((s) => s.activeLayer);
  const shouldShow = activeLayer === activeWhen;

  useRasterMapAttributions(
    `base-${sourceId}`,
    [{ sourceId, layerId, contributors: attributions }],
    shouldShow,
  );

  useMapStyleEffect(
    mapContext,
    (map) => {
      if (!shouldShow) return;
      const syncLayer = () => {
        if (tiles.length === 0) return;

        if (shouldShow && !map.getSource(sourceId)) {
          addAttributedRasterSource(
            map,
            sourceId,
            {
              type: "raster",
              tiles,
              tileSize,
              maxzoom,
              ...(bounds ? { bounds } : {}),
            },
            attributions,
            receiptMode,
          );
        }

        if (shouldShow && !map.getLayer(layerId)) {
          addLayerInSlot(
            map,
            {
              id: layerId,
              type: "raster",
              source: sourceId,
              paint: paint ?? {},
            },
            "base-raster",
            0,
          );
        }

        setLayerVisibility(map, layerId, shouldShow);
      };

      const unsubscribe = subscribeStyleLoaded(map, syncLayer);
      return () => {
        unsubscribe();
        removeSlottedLayers(map, [layerId], [sourceId]);
      };
    },
    {
      deps: [
        shouldShow,
        sourceId,
        layerId,
        tiles,
        tileSize,
        maxzoom,
        bounds,
        paint,
        attributions,
        receiptMode,
      ],
    },
  );

  return null;
}
