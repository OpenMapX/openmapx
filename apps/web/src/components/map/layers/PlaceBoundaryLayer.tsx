"use client";

import type { AreaGeometry, BBox } from "@openmapx/core";
import { usePlaceDetails, usePlaceStore } from "@openmapx/core";
import {
  contributorsForRecordFields,
  withFeatureContributors,
} from "@openmapx/mobility-core/contributors";
import { useLocale } from "next-intl";
import { useEffect, useMemo, useRef } from "react";
import { useMap } from "@/integration-api/map/MapContext";
import {
  EMPTY_FEATURE_COLLECTION,
  type MapLayerGroup,
  type SlottedLayer,
} from "@/integration-api/map/mapLayerGroup";
import { useMapLayerGroup } from "@/integration-api/map/useMapLayerGroup";
import { useRenderedMapAttributions } from "@/integration-api/overlay/useRenderedMapAttributions";
import { isUnanswered } from "@/lib/navigation/navigationConnectivity";
import { positionBounds } from "@/lib/positionBounds";

const SOURCE_ID = "place-boundary-source";
const LAYER_FILL = "place-boundary-fill";
const LAYER_LINE = "place-boundary-line";

// Muted red for the administrative boundary outline.
const BOUNDARY_COLOR = "#A52714";

/** Derive a [west, south, east, north] extent from a Polygon/MultiPolygon; null without positions. */
function bboxFromGeometry(geometry: AreaGeometry): BBox | null {
  const rings = geometry.type === "Polygon" ? geometry.coordinates : geometry.coordinates.flat();
  const bounds = positionBounds(rings.flat());
  return bounds && [bounds.west, bounds.south, bounds.east, bounds.north];
}

/**
 * Draws the administrative-boundary outline of the selected place (city,
 * region, country) as a dashed red border with a faint fill, and fits the map
 * to the whole area once per selection.
 *
 * The boundary geometry is supplied by `/api/places/:id` (see the server's
 * `enrichPlace`). We re-read it through `usePlaceDetails` with the same query
 * key the place panel uses, so React Query dedupes it to a single request.
 */
export function PlaceBoundaryLayer() {
  const { fitBounds, flyTo } = useMap();
  const locale = useLocale();
  const selectedPlace = usePlaceStore((s) => s.selectedPlace);

  // The search shows a place of known extent itself. For another area result
  // (`type: "region"`, carried onto the place as `category`) it leaves the camera
  // to us.
  const isFramed = selectedPlace?.boundingBox !== undefined;
  const isAreaSelection = selectedPlace?.category === "region";
  const selectedCoords = selectedPlace?.coordinates ?? null;

  // Mirror useMergedPlace's lookup args so the query key matches and React
  // Query serves the panel's already-fetched detail from cache.
  const isCoordinatePlace = selectedPlace?.primaryScheme === "coordinate";
  const placeDetailsId = isCoordinatePlace ? null : (selectedPlace?.id ?? null);
  const { data, isPaused, isError, failureReason } = usePlaceDetails(
    placeDetailsId,
    selectedPlace?.coordinates,
    selectedPlace?.name,
    locale,
    Boolean(selectedPlace?.address),
    selectedPlace?.savedReference,
  );

  const boundary = data?.boundary ?? null;
  const boundingBox = data?.boundingBox ?? null;
  const boundaryMissing =
    !boundary && (data !== undefined || isPaused || isError || isUnanswered(failureReason));
  const lastFittedId = useRef<string | null>(null);

  const boundaryFeatures = useMemo(
    () =>
      boundary && data
        ? {
            type: "FeatureCollection" as const,
            features: [
              withFeatureContributors(
                { type: "Feature" as const, properties: {}, geometry: boundary },
                contributorsForRecordFields(data, ["boundary"]),
              ),
            ],
          }
        : EMPTY_FEATURE_COLLECTION,
    [boundary, data],
  );

  const group = useMemo<MapLayerGroup>(
    () => ({
      sources: { [SOURCE_ID]: { type: "geojson", data: boundaryFeatures } },
      layers: [
        {
          id: LAYER_FILL,
          type: "fill",
          source: SOURCE_ID,
          paint: { "fill-color": BOUNDARY_COLOR, "fill-opacity": 0.05 },
          slot: "area-overlays",
          order: 7,
        },
        {
          id: LAYER_LINE,
          type: "line",
          source: SOURCE_ID,
          layout: { "line-join": "round", "line-cap": "round" },
          paint: {
            "line-color": BOUNDARY_COLOR,
            "line-width": 2.5,
            "line-opacity": 0.9,
            "line-dasharray": [1.5, 2],
          },
          slot: "area-overlays",
          order: 8,
        },
      ] satisfies SlottedLayer[],
    }),
    [boundaryFeatures],
  );
  useMapLayerGroup(group);
  useRenderedMapAttributions("place-boundary", [LAYER_FILL, LAYER_LINE], boundary !== null);

  // Camera behaviour is independent of drawing. Keep the once-per-selection
  // guard so a render or style rebuild cannot fight subsequent user panning.
  useEffect(() => {
    if (isFramed) {
      lastFittedId.current = placeDetailsId;
      return;
    }
    if (!boundary) {
      // Area selection without a boundary, or without a server to ask for it:
      // SearchBar skipped its fly, so move the camera here once so the search still lands.
      if (boundaryMissing && isAreaSelection && selectedCoords && placeDetailsId) {
        if (lastFittedId.current !== placeDetailsId) {
          lastFittedId.current = placeDetailsId;
          flyTo(selectedCoords, 11);
        }
      }
      return;
    }

    const fitId = placeDetailsId;
    if (fitId && lastFittedId.current !== fitId) {
      lastFittedId.current = fitId;
      const extent = boundingBox ?? bboxFromGeometry(boundary);
      // A boundary without a single position has no extent to fit.
      if (!extent) return;
      const [west, south, east, north] = extent;
      fitBounds(
        [
          [west, south],
          [east, north],
        ],
        60,
      );
    }
  }, [
    boundary,
    boundingBox,
    placeDetailsId,
    boundaryMissing,
    isFramed,
    isAreaSelection,
    selectedCoords,
    fitBounds,
    flyTo,
  ]);

  return null;
}
