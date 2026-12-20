"use client";

import { API_ENDPOINTS, apiClient, routeColor } from "@openmapx/core";
import { serializeContributors } from "@openmapx/mobility-core/contributors";
import type { MobilityEnvelope } from "@openmapx/mobility-core/result";
import type { TransitRoute } from "@openmapx/mobility-core/transit";
import { useMemo } from "react";
import { addLayerInSlot } from "@/integration-api/map/layerStack";
import { findVectorLineReference, setLayerVisibility } from "@/integration-api/map/layerStyleUtils";
import { useMap } from "@/integration-api/map/MapContext";
import { EMPTY_FEATURE_COLLECTION, type MapLayerGroup } from "@/integration-api/map/mapLayerGroup";
import { subscribeStyleLoaded } from "@/integration-api/map/styleLoadedSync";
import { useGeoJsonSourceDataBridge } from "@/integration-api/map/useGeoJsonSourceDataBridge";
import { useMapLayerGroup } from "@/integration-api/map/useMapLayerGroup";
import { useMapStyleEffect } from "@/integration-api/map/useMapStyleEffect";
import { useTransitItineraryOnMap } from "@/integration-api/map/useTransitItineraryOnMap";
import { useRenderedMapAttributions } from "@/integration-api/overlay/useRenderedMapAttributions";
import { PRIMARY_BLUE_HEX } from "@/integration-api/runtime/theme";
import { useTransitStore } from "./store";

const TRANSIT_LAYER_ID = "openmapx-transit-layer";
const TRANSIT_LAYER_HINTS = [
  /rail/i,
  /transit/i,
  /tram/i,
  /subway/i,
  /bus/i,
  /transport/i,
] as const;

// MOTIS operated-route network drawn on top of the basemap transit lines. The
// basemap layer is the cheap global base (OSM infrastructure); this enhancement
// shows the actually-operated routes from ingested feeds, but only where we have
// coverage and only when zoomed in (to bound the query + result size).
const MOTIS_SOURCE_ID = "openmapx-transit-motis-source";
const MOTIS_LINE_ID = "openmapx-transit-motis-line";
const MOTIS_MIN_ZOOM = 11;
const MOTIS_FETCH_DEBOUNCE_MS = 350;

const TRANSIT_LINE_OPACITY = 0.95;
const MOTIS_LINE_OPACITY = 0.9;
// While a chosen itinerary is drawn, the network recedes to context: still
// readable as "where the lines run", but no longer competing with the one route
// the traveller picked.
const RECEDED_LINE_OPACITY = 0.25;

function motisGroup(receded: boolean): MapLayerGroup {
  return {
    sources: { [MOTIS_SOURCE_ID]: { type: "geojson", data: EMPTY_FEATURE_COLLECTION } },
    layers: [
      {
        id: MOTIS_LINE_ID,
        type: "line",
        source: MOTIS_SOURCE_ID,
        paint: {
          "line-color": ["get", "color"],
          "line-opacity": receded ? RECEDED_LINE_OPACITY : MOTIS_LINE_OPACITY,
          "line-width": ["interpolate", ["linear"], ["zoom"], 11, 1.5, 14, 3, 17, 5],
        },
        layout: { "line-cap": "round", "line-join": "round" },
        slot: "overlay-lines",
        order: 5,
      },
    ],
  };
}

export function TransitLayer() {
  const mapContext = useMap();
  const { mapRef, mapReady, styleVersion } = mapContext;
  const showTransit = useTransitStore((s) => s.panelOpen && s.layerVisible);
  const receded = useTransitItineraryOnMap();
  const {
    publish: publishGeoJson,
    reset: resetGeoJson,
    beginRequest,
  } = useGeoJsonSourceDataBridge({
    mapRef,
    mapReady,
    styleVersion,
    visible: showTransit,
  });

  useRenderedMapAttributions("overlay-transit:routes", [MOTIS_LINE_ID], showTransit);

  // The basemap transit lines are restyled from whichever vector source the
  // current basemap draws them from, so the layer is placed by hand rather
  // than declared in a group. It is hidden rather than removed when the
  // overlay is switched off.
  useMapStyleEffect(
    mapContext,
    (map) => {
      if (!showTransit) {
        setLayerVisibility(map, TRANSIT_LAYER_ID, false);
        return;
      }

      const opacity = receded ? RECEDED_LINE_OPACITY : TRANSIT_LINE_OPACITY;
      return subscribeStyleLoaded(map, () => {
        if (!map.getLayer(TRANSIT_LAYER_ID)) {
          const reference = findVectorLineReference(map, TRANSIT_LAYER_HINTS);
          if (!reference) return;
          addLayerInSlot(
            map,
            {
              id: TRANSIT_LAYER_ID,
              type: "line",
              source: reference.source,
              "source-layer": reference.sourceLayer,
              filter: ["in", "class", "transit", "rail", "subway", "tram", "bus", "ferry", "train"],
              paint: {
                "line-color": [
                  "match",
                  ["get", "class"],
                  "subway",
                  PRIMARY_BLUE_HEX,
                  "tram",
                  "#0F9D58",
                  "rail",
                  "#5F6368",
                  "bus",
                  "#F29900",
                  "ferry",
                  "#00ACC1",
                  "#34A853",
                ],
                "line-opacity": opacity,
                "line-width": ["interpolate", ["linear"], ["zoom"], 6, 0.9, 10, 1.8, 14, 3],
              },
              layout: {
                "line-cap": "round",
                "line-join": "round",
              },
            },
            "overlay-lines",
            4,
          );
        }
        setLayerVisibility(map, TRANSIT_LAYER_ID, true);
        // A paint change emits another `styledata`; skipping an unchanged value
        // lets that pass settle.
        if (map.getPaintProperty(TRANSIT_LAYER_ID, "line-opacity") !== opacity) {
          map.setPaintProperty(TRANSIT_LAYER_ID, "line-opacity", opacity);
        }
      });
    },
    { deps: [showTransit, receded] },
  );

  useMapLayerGroup(
    useMemo(() => (showTransit ? motisGroup(receded) : null), [showTransit, receded]),
  );

  // The operated-route network follows the viewport: fetched from /routes?bbox
  // after each move, and only past MOTIS_MIN_ZOOM.
  useMapStyleEffect(
    mapContext,
    (map) => {
      let disposed = false;
      let debounceTimer: ReturnType<typeof setTimeout> | null = null;
      let activeRequest: ReturnType<typeof beginRequest> | null = null;

      const fetchNetwork = async () => {
        if (disposed) return;
        const request = beginRequest();
        activeRequest = request;
        if (map.getZoom() < MOTIS_MIN_ZOOM) {
          resetGeoJson([{ sourceId: MOTIS_SOURCE_ID, data: EMPTY_FEATURE_COLLECTION }]);
          return;
        }
        const b = map.getBounds();
        try {
          const env = await apiClient.get<MobilityEnvelope<TransitRoute[]>>(
            API_ENDPOINTS.transitRoutes,
            {
              sw_lat: String(b.getSouth()),
              sw_lng: String(b.getWest()),
              ne_lat: String(b.getNorth()),
              ne_lng: String(b.getEast()),
              zoom: String(Math.floor(map.getZoom())),
            },
            { signal: request.signal },
          );
          // Ignore stale responses (user kept panning) and post-unmount results.
          if (disposed || !request.isCurrent()) return;
          const features = networkRouteFeatures(env.data ?? []);
          publishGeoJson([
            { sourceId: MOTIS_SOURCE_ID, data: { type: "FeatureCollection", features } },
          ]);
        } catch {
          // Soft-fail: leave the basemap transit lines in place.
        }
      };

      const scheduleFetch = () => {
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(fetchNetwork, MOTIS_FETCH_DEBOUNCE_MS);
      };

      scheduleFetch();
      map.on("moveend", scheduleFetch);
      return () => {
        disposed = true;
        activeRequest?.cancel();
        if (debounceTimer) clearTimeout(debounceTimer);
        map.off("moveend", scheduleFetch);
      };
    },
    { enabled: showTransit, deps: [beginRequest, publishGeoJson, resetGeoJson] },
  );

  return null;
}

/** Only drawable routes become map records; envelope peers are never their suppliers. */
export function networkRouteFeatures(routes: readonly TransitRoute[]): GeoJSON.Feature[] {
  return routes
    .filter(
      (route) =>
        route.geometry &&
        (route.geometry.type === "LineString"
          ? route.geometry.coordinates.length >= 2
          : route.geometry.coordinates.some((line) => line.length >= 2)),
    )
    .map((route) => ({
      type: "Feature",
      properties: {
        color: routeColor(route, "#34A853"),
        routeId: route.id,
        _mapAttributions: serializeContributors(route.contributors ?? []),
      },
      geometry: route.geometry as GeoJSON.Geometry,
    }));
}
