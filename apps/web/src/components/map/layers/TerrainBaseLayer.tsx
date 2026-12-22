"use client";

import { useColorScheme } from "@mui/material/styles";
import { useLayerStore } from "@openmapx/core";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import { useEffect, useMemo } from "react";
import { useMap } from "@/integration-api/map/MapContext";
import { subscribeStyleLoaded } from "@/integration-api/map/styleLoadedSync";
import { useMapStyleEffect } from "@/integration-api/map/useMapStyleEffect";
import { useRenderedMapAttributions } from "@/integration-api/overlay/useRenderedMapAttributions";
import { useEnv } from "@/integration-api/runtime/EnvProvider";
import { useOfflinePackageActive } from "@/lib/offlineAreas";
import { contourDemTileUrl, generatedContourUrl } from "./generatedContours";
import {
  syncTerrainContrast,
  syncTerrainStyle,
  TERRAIN_CONTOUR_LAYERS,
  type TerrainRelief,
  terrainContourContributors,
  terrainDemContributors,
} from "./terrainStyle";

/**
 * Elevation on the vector basemap: soft mountain shading on the default street
 * map, and the full relief with contours and 3D terrain on the Terrain base.
 * Raster bases cover the vector land cover, so they get none.
 */
export function TerrainBaseLayer({ mountainous = false }: { mountainous?: boolean }) {
  const mapContext = useMap();
  const { mapRef, mapReady } = mapContext;
  const env = useEnv();
  const activeLayer = useLayerStore((state) => state.activeLayer);
  const offlinePackageActive = useOfflinePackageActive();
  const { mode, systemMode } = useColorScheme();
  const dark = (mode === "system" ? systemMode : mode) === "dark";
  const relief: TerrainRelief =
    !env.terrainDemTilejsonUrl || offlinePackageActive
      ? "off"
      : activeLayer === "terrain"
        ? "full"
        : activeLayer === "default"
          ? "subtle"
          : "off";
  const enabled = relief !== "off";

  const attributions = useMemo<Attribution[]>(
    () =>
      enabled
        ? [
            {
              sourceId: "terrain-elevation",
              name: env.terrainAttributionName,
              url: env.terrainAttributionUrl,
            },
          ]
        : [],
    [enabled, env.terrainAttributionName, env.terrainAttributionUrl],
  );
  useRenderedMapAttributions("terrain-elevation", TERRAIN_CONTOUR_LAYERS, enabled, {
    resolveCustomContributors: () => (mapRef.current ? terrainDemContributors(mapRef.current) : []),
    resolveFeatureContributors: () =>
      mapRef.current ? terrainContourContributors(mapRef.current) : [],
  });

  useMapStyleEffect(
    mapContext,
    (map) => {
      let disposed = false;
      let unsubscribe: (() => void) | undefined;
      const subscribe = (contourUrl?: string) => {
        if (disposed) return;
        unsubscribe?.();
        unsubscribe = subscribeStyleLoaded(map, () =>
          syncTerrainStyle(map, relief, {
            demUrl: env.terrainDemTilejsonUrl,
            contoursUrl: contourUrl === "" ? "" : env.terrainContourTilejsonUrl,
            demEncoding: env.terrainDemEncoding,
            generatedContourUrl: contourUrl,
            dark,
            contributors: attributions,
          }),
        );
      };
      if (relief === "full" && env.terrainContourMode === "generated") {
        // Contours are optional; an unresolved TileJSON/worker must not delay relief.
        subscribe("");
        void contourDemTileUrl(env.terrainDemTileUrlTemplate, env.terrainDemTilejsonUrl)
          .then((tileUrl) =>
            disposed ? undefined : generatedContourUrl(tileUrl, env.terrainDemEncoding),
          )
          .then((url) => {
            if (url) subscribe(url);
          })
          .catch(() => {
            // Elevation and hillshade are already active if optional setup fails.
          });
      } else {
        subscribe();
      }
      return () => {
        disposed = true;
        unsubscribe?.();
      };
    },
    {
      deps: [
        relief,
        env.terrainDemTilejsonUrl,
        env.terrainDemTileUrlTemplate,
        env.terrainDemEncoding,
        env.terrainContourMode,
        env.terrainContourTilejsonUrl,
        dark,
        attributions,
      ],
    },
  );

  // Paint changes must not restart DEM or contour worker setup.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady || relief !== "full" || !mountainous) return;
    const unsubscribe = subscribeStyleLoaded(map, () => syncTerrainContrast(map, true));
    return () => {
      unsubscribe();
      syncTerrainContrast(map, false);
    };
  }, [mapReady, mapRef, relief, mountainous]);

  return null;
}
