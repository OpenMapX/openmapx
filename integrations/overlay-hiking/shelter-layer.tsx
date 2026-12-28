"use client";

import { useDebouncedCallback } from "@openmapx/core";
import { readCapturedContributors } from "@openmapx/integration-framework";
import * as maplibregl from "maplibre-gl";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { labelPaint, useDarkMap } from "@/integration-api/map/labelPaint";
import { useMap } from "@/integration-api/map/MapContext";
import { EMPTY_FEATURE_COLLECTION, type MapLayerGroup } from "@/integration-api/map/mapLayerGroup";
import { buildPopup } from "@/integration-api/map/popup";
import { buildPopupCreditsHtml } from "@/integration-api/map/popupCredits";
import { useGeoJsonSourceDataBridge } from "@/integration-api/map/useGeoJsonSourceDataBridge";
import { useMapLayerGroup } from "@/integration-api/map/useMapLayerGroup";
import {
  useMapOverlayInteraction,
  useMapOverlayPopup,
} from "@/integration-api/map/useMapOverlayInteraction";
import { useRenderedMapAttributions } from "@/integration-api/overlay/useRenderedMapAttributions";
import { useEnv } from "@/integration-api/runtime/EnvProvider";
import { usePopupCreditOptions } from "@/integration-api/runtime/usePopupCreditOptions";
import { SHELTER_COLORS } from "./colors";
import { useHikingStore } from "./store";

const SOURCE_ID = "openmapx-shelters-source";
const CIRCLE_LAYER_ID = "openmapx-shelters-circles";
const LABEL_LAYER_ID = "openmapx-shelters-labels";
const INTERACTIVE_LAYERS = [CIRCLE_LAYER_ID] as const;
const MIN_ZOOM = 10;

const SHELTER_TYPE_KEYS: Record<string, string> = {
  refuge: "refuge",
  cabane: "cabin",
  gite: "guesthouse",
  pt_eau: "waterPoint",
  pt_passage: "difficultPassage",
  abri: "naturalShelter",
};

const shelterGroup = (dark: boolean): MapLayerGroup => ({
  sources: { [SOURCE_ID]: { type: "geojson", data: EMPTY_FEATURE_COLLECTION } },
  layers: [
    {
      id: CIRCLE_LAYER_ID,
      type: "circle",
      source: SOURCE_ID,
      minzoom: MIN_ZOOM,
      slot: "overlay-points",
      order: 7,
      paint: {
        "circle-color": [
          "case",
          ["==", ["get", "status"], "closed"],
          SHELTER_COLORS.closed,
          [
            "match",
            ["get", "type"],
            "refuge",
            SHELTER_COLORS.refuge,
            "gite",
            SHELTER_COLORS.gite,
            "pt_eau",
            SHELTER_COLORS.pt_eau,
            "pt_passage",
            SHELTER_COLORS.pt_passage,
            "abri",
            SHELTER_COLORS.abri,
            SHELTER_COLORS.cabane,
          ],
        ],
        "circle-radius": ["interpolate", ["linear"], ["zoom"], MIN_ZOOM, 4, 16, 8],
        "circle-stroke-color": "#ffffff",
        "circle-stroke-width": 1.5,
        "circle-opacity": 0.9,
      },
    },
    {
      id: LABEL_LAYER_ID,
      type: "symbol",
      source: SOURCE_ID,
      minzoom: 12,
      slot: "overlay-markers",
      order: 4,
      layout: {
        "text-field": ["get", "name"],
        "text-size": 11,
        "text-offset": [0, 1.3],
        "text-anchor": "top",
        "text-optional": true,
        "text-max-width": 8,
      },
      paint: labelPaint(dark),
    },
  ],
});

export function MountainShelterLayer() {
  const { mapRef, mapReady, styleVersion } = useMap();
  const env = useEnv();
  const layerVisible = useHikingStore((s) => s.layerVisible);
  useRenderedMapAttributions("hiking-shelters", [CIRCLE_LAYER_ID, LABEL_LAYER_ID], layerVisible);
  const t = useTranslations("hiking");
  const popup = useMapOverlayPopup(layerVisible);
  const { publish: publishGeoJson, beginRequest } = useGeoJsonSourceDataBridge({
    mapRef,
    mapReady,
    styleVersion,
    visible: layerVisible,
  });
  const shelterLabelsRef = useRef<Record<string, string>>({});
  shelterLabelsRef.current = Object.fromEntries(
    Object.entries(SHELTER_TYPE_KEYS).map(([type, key]) => [type, t(key)]),
  );

  const fetchShelters = useCallback(async () => {
    const map = mapRef.current;
    if (!map || map.getZoom() < MIN_ZOOM) return;

    const bounds = map.getBounds();
    const { apiUrl } = env;
    const url = `${apiUrl}/api/integrations/overlay-hiking/hiking/shelters?south=${bounds.getSouth()}&west=${bounds.getWest()}&north=${bounds.getNorth()}&east=${bounds.getEast()}`;

    const request = beginRequest();
    try {
      const res = await fetch(url, { signal: request.signal });
      if (!request.isCurrent() || !res.ok) return;
      const data = await res.json();
      if (!request.isCurrent()) return;
      publishGeoJson([{ sourceId: SOURCE_ID, data }]);
    } catch {
      // Silent failure
    }
  }, [beginRequest, env, mapRef, publishGeoJson]);

  const dark = useDarkMap();
  useMapLayerGroup(useMemo(() => (layerVisible ? shelterGroup(dark) : null), [layerVisible, dark]));

  // Showing the overlay fetches the view immediately.
  useEffect(() => {
    if (mapReady && layerVisible) void fetchShelters();
  }, [mapReady, layerVisible, fetchShelters]);

  // Refetch on pan/zoom
  const debouncedFetch = useDebouncedCallback(() => void fetchShelters(), 800);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady || !layerVisible) return;

    map.on("moveend", debouncedFetch);
    return () => {
      map.off("moveend", debouncedFetch);
    };
  }, [mapReady, mapRef, layerVisible, debouncedFetch]);

  // Click popup; hiding the overlay closes the popup.
  const creditOptions = usePopupCreditOptions();
  useMapOverlayInteraction({
    id: "overlay-hiking-shelters",
    layerIds: [...INTERACTIVE_LAYERS],
    priority: 50,
    enabled: layerVisible,
    onClick: ({ features }) => {
      const f = features[0];
      if (!f) return;
      const props = f.properties as Record<string, string | number>;
      const coords = (f.geometry as { coordinates: number[] }).coordinates as [number, number];
      const name = String(props.name || t("unnamedShelter"));
      const type = String(props.type || "");
      const typeLabel = shelterLabelsRef.current[type] || type;
      const altitude = props.altitude ? t("elevation", { metres: Number(props.altitude) }) : "";
      const closed = props.status === "closed";
      const beds = props.capacity && !closed ? t("beds", { count: Number(props.capacity) }) : "";

      const html = buildPopup({
        title: name,
        subtitle: typeLabel,
        tags: props.status
          ? [{ text: t(String(props.status)), tone: closed ? "error" : "warning" }]
          : [],
        facts: [altitude, beds],
        links: [{ label: t("moreInfo"), href: String(props.url ?? "") }],
      });

      popup.show(
        new maplibregl.Popup({
          closeButton: true,
          maxWidth: "260px",
          className: "omx-popup",
        })
          .setLngLat(coords)
          .setHTML(
            html +
              buildPopupCreditsHtml(
                readCapturedContributors(props._mapAttributions) ?? [],
                creditOptions,
              ),
          ),
      );
    },
  });

  return null;
}
