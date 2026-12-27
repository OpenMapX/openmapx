"use client";

import { useDebouncedCallback, useOverlayExclusion } from "@openmapx/core";
import {
  type ContributingRecord,
  readCapturedContributors,
  withFeatureContributors,
} from "@openmapx/integration-framework";
import * as maplibregl from "maplibre-gl";
import { useLocale, useTranslations } from "next-intl";
import { useCallback, useEffect, useMemo, useRef } from "react";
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
import { useMapStyleEffect } from "@/integration-api/map/useMapStyleEffect";
import { useOverlayMinZoom } from "@/integration-api/overlay/overlayZoomGate";
import { useRenderedMapAttributions } from "@/integration-api/overlay/useRenderedMapAttributions";
import { useEnv } from "@/integration-api/runtime/EnvProvider";
import { useDateTimeFormat } from "@/integration-api/runtime/useDateTimeFormat";
import { usePopupCreditOptions } from "@/integration-api/runtime/usePopupCreditOptions";
import { type EnvironmentSensorType, useEnvironmentStore } from "./store";

const ENV_SOURCE_ID = "opensensemap-env";
const ENV_LAYER_ID = "env-circle-layer";
const ENV_LABEL_LAYER_ID = "env-label-layer";

interface ColorScale {
  stops: [number, string][];
  unit: string;
}

const COLOR_SCALES: Record<EnvironmentSensorType, ColorScale> = {
  temperature: {
    stops: [
      [-10, "#2196F3"],
      [0, "#4FC3F7"],
      [15, "#66BB6A"],
      [25, "#FFA726"],
      [35, "#E53935"],
    ],
    unit: "°C",
  },
  humidity: {
    stops: [
      [20, "#FDD835"],
      [50, "#66BB6A"],
      [90, "#1E88E5"],
    ],
    unit: "%",
  },
  pm25: {
    stops: [
      [0, "#66BB6A"],
      [35, "#FDD835"],
      [75, "#FF9800"],
      [150, "#E53935"],
    ],
    unit: "µg/m³",
  },
  pm10: {
    stops: [
      [0, "#66BB6A"],
      [50, "#FDD835"],
      [100, "#FF9800"],
      [250, "#E53935"],
    ],
    unit: "µg/m³",
  },
  pressure: {
    stops: [
      [980, "#42A5F5"],
      [1000, "#66BB6A"],
      [1013, "#A5D6A7"],
      [1030, "#FFA726"],
      [1040, "#FF7043"],
    ],
    unit: "hPa",
  },
  uv: {
    stops: [
      [0, "#66BB6A"],
      [250, "#FDD835"],
      [500, "#FF9800"],
      [1000, "#E53935"],
      [2000, "#7B1FA2"],
    ],
    unit: "µW/cm²",
  },
  noise: {
    stops: [
      [30, "#66BB6A"],
      [50, "#FDD835"],
      [70, "#FF9800"],
      [85, "#E53935"],
    ],
    unit: "dB",
  },
};

interface SensorReading {
  title: string;
  /** Set where the title is this app's own word rather than the station's. */
  sensorType?: EnvironmentSensorType;
  value: number;
  unit: string;
}

interface EnvStation extends ContributingRecord {
  id: string;
  name: string;
  lat: number;
  lng: number;
  value: number;
  unit: string;
  sensorTitle: string;
  sensorType: string;
  lastUpdated: string;
  exposure: string;
  model: string;
  allSensors: SensorReading[];
}

function buildGeoJson(stations: EnvStation[]) {
  return {
    type: "FeatureCollection" as const,
    features: stations.map((s) =>
      withFeatureContributors(
        {
          type: "Feature" as const,
          geometry: { type: "Point" as const, coordinates: [s.lng, s.lat] },
          properties: {
            id: s.id,
            name: s.name,
            value: s.value,
            unit: s.unit,
            sensorTitle: s.sensorTitle,
            lastUpdated: s.lastUpdated,
            model: s.model,
            allSensors: JSON.stringify(s.allSensors),
            label: `${Math.round(s.value)}`,
          },
        },
        s.contributors ?? [],
      ),
    ),
  };
}

function buildColorExpr(scale: ColorScale): unknown[] {
  const expr: unknown[] = ["interpolate", ["linear"], ["get", "value"]];
  for (const [stop, color] of scale.stops) {
    expr.push(stop, color);
  }
  return expr;
}

function environmentGroup(scale: ColorScale, minZoom: number): MapLayerGroup {
  return {
    sources: { [ENV_SOURCE_ID]: { type: "geojson", data: EMPTY_FEATURE_COLLECTION } },
    layers: [
      {
        id: ENV_LAYER_ID,
        type: "circle",
        source: ENV_SOURCE_ID,
        minzoom: minZoom,
        slot: "overlay-points",
        order: 1,
        paint: {
          "circle-radius": ["interpolate", ["linear"], ["zoom"], 7, 5, 10, 14, 14, 18],
          "circle-color": buildColorExpr(scale) as maplibregl.ExpressionSpecification,
          "circle-opacity": 0.85,
          "circle-stroke-color": "#ffffff",
          "circle-stroke-width": ["interpolate", ["linear"], ["zoom"], 7, 1, 10, 2],
          "circle-stroke-opacity": 0.8,
        },
      },
      {
        id: ENV_LABEL_LAYER_ID,
        type: "symbol",
        source: ENV_SOURCE_ID,
        minzoom: 10,
        slot: "overlay-markers",
        order: 3,
        layout: {
          "text-field": ["get", "label"],
          "text-font": ["Noto Sans Bold"],
          "text-size": ["interpolate", ["linear"], ["zoom"], 10, 10, 14, 13],
          "text-allow-overlap": true,
          "text-ignore-placement": true,
        },
        paint: {
          "text-color": "#ffffff",
        },
      },
    ],
  };
}

export function EnvironmentLayer() {
  const t = useTranslations("environment");
  const locale = useLocale();
  const dates = useDateTimeFormat();
  const mapContext = useMap();
  const { mapRef, mapReady, styleVersion } = mapContext;
  const env = useEnv();
  const layerVisible = useEnvironmentStore((s) => s.layerVisible);
  // Declared in this integration's manifest, the same gate the layer selector
  // applies: below it we skip fetching and keep the circles hidden, so an
  // overlay left on while zooming out can't pull stations for a continent.
  const minZoom = useOverlayMinZoom("environment");
  useRenderedMapAttributions("environment", [ENV_LAYER_ID, ENV_LABEL_LAYER_ID], layerVisible);
  const sensorType = useEnvironmentStore((s) => s.sensorType);
  const setLoading = useEnvironmentStore((s) => s.setLoading);
  const setStationCount = useEnvironmentStore((s) => s.setStationCount);

  useOverlayExclusion("environment", layerVisible);

  const popup = useMapOverlayPopup(layerVisible);
  const creditOptions = usePopupCreditOptions();
  const creditOptionsRef = useRef(creditOptions);
  useEffect(() => {
    creditOptionsRef.current = creditOptions;
  }, [creditOptions]);
  const { publish: publishGeoJson, beginRequest } = useGeoJsonSourceDataBridge({
    mapRef,
    mapReady,
    styleVersion,
    visible: layerVisible,
  });

  const fetchStations = useCallback(async () => {
    const map = mapRef.current;
    if (!map) return;
    const request = beginRequest();
    if (map.getZoom() < minZoom) {
      setLoading(false);
      useEnvironmentStore.setState({ status: "zoom", stationCount: 0 });
      return;
    }

    const bounds = map.getBounds();
    const url =
      `${env.apiUrl}/api/integrations/overlay-environment/stations` +
      `?south=${bounds.getSouth()}&west=${bounds.getWest()}` +
      `&north=${bounds.getNorth()}&east=${bounds.getEast()}` +
      `&sensor=${sensorType}`;

    setLoading(true);
    try {
      const res = await fetch(url, { signal: request.signal });
      if (!request.isCurrent()) return;
      if (!res.ok) {
        useEnvironmentStore.setState({ status: "unavailable" });
        return;
      }
      const stations = (await res.json()) as EnvStation[];
      if (!request.isCurrent()) return;
      useEnvironmentStore.setState({
        status: stations.length === 0 ? "empty" : null,
        stationCount: stations.length,
      });

      const geojson = buildGeoJson(stations);
      publishGeoJson([{ sourceId: ENV_SOURCE_ID, data: geojson }]);
    } catch {
      if (request.isCurrent()) useEnvironmentStore.setState({ status: "unavailable" });
    } finally {
      if (request.isLatest()) setLoading(false);
    }
  }, [beginRequest, env.apiUrl, mapRef, sensorType, publishGeoJson, setLoading, minZoom]);

  useMapLayerGroup(
    useMemo(
      () => (layerVisible ? environmentGroup(COLOR_SCALES[sensorType], minZoom) : null),
      [layerVisible, sensorType, minZoom],
    ),
  );

  // Showing the overlay or switching sensor fetches the viewport immediately.
  useEffect(() => {
    if (!mapReady) return;
    // Readings of the previous sensor mean nothing on the new one's scale.
    setStationCount(0);
    publishGeoJson([{ sourceId: ENV_SOURCE_ID, data: EMPTY_FEATURE_COLLECTION }]);
    if (layerVisible) void fetchStations();
  }, [mapReady, layerVisible, fetchStations, setStationCount, publishGeoJson]);

  const debouncedFetch = useDebouncedCallback(() => {
    void fetchStations();
  }, 800);

  useMapStyleEffect(
    mapContext,
    (map) => {
      map.on("moveend", debouncedFetch);
      return () => {
        map.off("moveend", debouncedFetch);
      };
    },
    { enabled: layerVisible, deps: [debouncedFetch] },
  );

  // Click popup
  useMapOverlayInteraction({
    id: "overlay-environment",
    layerIds: [ENV_LAYER_ID],
    priority: 50,
    enabled: layerVisible,
    onClick: ({ features }) => {
      const f = features[0];
      if (!f) return;
      const p = f.properties as Record<string, string | number>;
      const coords = (f.geometry as { coordinates: number[] }).coordinates as [number, number];

      const name = String(p.name || t("unnamedStation"));
      const model = String(p.model || "");
      const lastUp = p.lastUpdated ? dates.dateTime(String(p.lastUpdated)) : "";

      const number = new Intl.NumberFormat(locale, {
        minimumFractionDigits: 1,
        maximumFractionDigits: 1,
      });

      // Parse all sensors from JSON string
      let allSensors: SensorReading[] = [];
      try {
        allSensors = JSON.parse(String(p.allSensors || "[]")) as SensorReading[];
      } catch {
        // fallback to just the primary sensor
        allSensors = [
          {
            title: String(p.sensorTitle || ""),
            value: Number(p.value),
            unit: String(p.unit || ""),
          },
        ];
      }

      const html = buildPopup(
        {
          title: name,
          subtitle: model,
          rows: allSensors.map((s) => ({
            label: s.sensorType ? t(s.sensorType) : s.title,
            value: `${number.format(s.value)} ${s.unit}`,
          })),
          notes: [lastUp],
        },
        buildPopupCreditsHtml(readCapturedContributors(p._mapAttributions) ?? [], {
          ...creditOptionsRef.current,
          dark: document.documentElement.classList.contains("dark"),
        }),
      );

      popup.show(
        new maplibregl.Popup({
          closeButton: true,
          maxWidth: "260px",
          className: "omx-popup",
        })
          .setLngLat(coords)
          .setHTML(html),
      );
    },
  });

  return null;
}
