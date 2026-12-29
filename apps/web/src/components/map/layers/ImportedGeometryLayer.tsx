"use client";

import type { ImportedGeometry } from "@openmapx/core";
import { useImportedGeometryStore } from "@openmapx/core";
import { savedPlaceContributors } from "@openmapx/core/saved-place-contributors";
import { useEffect, useMemo, useRef } from "react";
import { labelPaint, useDarkMap } from "@/integration-api/map/labelPaint";
import { useMap } from "@/integration-api/map/MapContext";
import type { MapLayerGroup } from "@/integration-api/map/mapLayerGroup";
import { useMapLayerGroup } from "@/integration-api/map/useMapLayerGroup";
import { useRenderedMapAttributions } from "@/integration-api/overlay/useRenderedMapAttributions";
import { importedTracks, turnedRound } from "@/lib/importedTracks";
import { importOnMap } from "@/lib/importOnMap";

const SOURCE = "imported-geometry-source";
const TRACK_SOURCE = "imported-geometry-track-source";
const FILL = "imported-geometry-fill";
const LINE = "imported-geometry-line";
const POINT = "imported-geometry-point";
const LABEL = "imported-geometry-label";
const ARROW = "imported-geometry-arrow";
const LAYERS = [FILL, LINE, POINT, LABEL];
// Purple: distinct from the route (blue) and admin-boundary (red) overlays.
const COLOR = "#7c3aed";

/**
 * Draws the user-imported GPX/GeoJSON/KML overlay: polygons (filled), lines, and
 * points with their names, in a distinct purple, with arrows along the tracks.
 * Fits the map to the import once per file.
 */
export function ImportedGeometryLayer() {
  const { mapReady, fitBounds } = useMap();
  const dark = useDarkMap();
  const imported = useImportedGeometryStore((s) => s.imported);
  const reversed = useImportedGeometryStore((s) => s.reversed);
  // The import this layer has already framed the camera to, so a style reload
  // never yanks the camera back and discards the user's pan.
  const fittedRef = useRef<ImportedGeometry | null>(null);

  useRenderedMapAttributions("imported-geometry", LAYERS, Boolean(imported), {
    // Only the label shows the name; the other layers carry their credits already.
    resolveFeatureContributors: (feature) =>
      feature.layer.id === LABEL
        ? savedPlaceContributors(feature.properties?.fieldContributors, ["lat", "lng", "name"])
        : undefined,
  });

  const display = useMemo(() => imported && importOnMap(imported.geojson), [imported]);
  const group = useMemo<MapLayerGroup | null>(
    () =>
      display
        ? {
            sources: { [SOURCE]: { type: "geojson", data: display.geojson } },
            layers: [
              {
                id: FILL,
                type: "fill",
                source: SOURCE,
                filter: ["==", "$type", "Polygon"],
                paint: { "fill-color": COLOR, "fill-opacity": 0.12 },
                slot: "area-overlays",
                order: 11,
              },
              {
                id: LINE,
                type: "line",
                source: SOURCE,
                filter: ["in", "$type", "LineString", "Polygon"],
                layout: { "line-join": "round", "line-cap": "round" },
                paint: { "line-color": COLOR, "line-width": 3, "line-opacity": 0.9 },
                slot: "overlay-lines",
                order: 15,
              },
              {
                id: POINT,
                type: "circle",
                source: SOURCE,
                filter: ["==", "$type", "Point"],
                paint: {
                  "circle-radius": 5,
                  "circle-color": COLOR,
                  "circle-stroke-color": "#ffffff",
                  "circle-stroke-width": 2,
                },
                // Above the basemap's own icons, which would cover it otherwise.
                slot: "route-markers",
                order: 4,
              },
              {
                id: LABEL,
                type: "symbol",
                source: SOURCE,
                filter: ["==", "$type", "Point"],
                layout: {
                  "text-field": ["get", "name"],
                  "text-size": 12,
                  "text-anchor": "top",
                  "text-offset": [0, 0.8],
                  "text-max-width": 10,
                },
                paint: labelPaint(dark),
                slot: "route-markers",
                order: 4.5,
              },
            ],
          }
        : null,
    [display, dark],
  );
  useMapLayerGroup(group);

  const arrows = useMemo<MapLayerGroup | null>(() => {
    if (!imported) return null;
    const features = importedTracks(imported, display?.geojson).map((track): GeoJSON.Feature => {
      const { lines } = reversed.has(track.feature) ? turnedRound(track) : track;
      const geometry = { type: "MultiLineString" as const, coordinates: lines };
      return { type: "Feature", properties: {}, geometry };
    });
    return {
      sources: {
        [TRACK_SOURCE]: { type: "geojson", data: { type: "FeatureCollection", features } },
      },
      layers: [
        {
          id: ARROW,
          type: "symbol",
          source: TRACK_SOURCE,
          layout: {
            "symbol-placement": "line",
            "symbol-spacing": 80,
            "text-field": "›",
            "text-size": 26,
            // Its tip is a little below the middle of a line of text.
            "text-offset": [0, -0.1],
            "text-keep-upright": false,
            // Says which way the line under it runs, and leaves the names around it alone.
            "text-ignore-placement": true,
          },
          paint: { ...labelPaint(dark), "text-color": COLOR },
          slot: "overlay-lines",
          order: 15.5,
        },
      ],
    };
  }, [imported, display, reversed, dark]);
  useMapLayerGroup(arrows);

  // Frame each imported file once.
  useEffect(() => {
    if (!mapReady || !imported) {
      if (!imported) fittedRef.current = null;
      return;
    }
    if (fittedRef.current === imported) return;
    fittedRef.current = imported;
    const box = display?.box;
    if (box) {
      fitBounds(
        [
          [box[0], box[1]],
          [box[2], box[3]],
        ],
        60,
      );
    }
  }, [imported, display, mapReady, fitBounds]);

  return null;
}
