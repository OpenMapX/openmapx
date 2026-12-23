"use client";

import { escapeHtml, useDebouncedCallback, useOverlayExclusion } from "@openmapx/core";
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
      [3, "#FDD835"],
      [6, "#FF9800"],
      [8, "#E53935"],
      [11, "#7B1FA2"],
    ],
    unit: "UV",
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
          "text-font": ["Open Sans Bold", "Arial Unicode MS Bold"],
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
    if (!map || map.getZoom() < minZoom) return;

    const bounds = map.getBounds();
    const url =
      `${env.apiUrl}/api/integrations/overlay-environment/stations` +
      `?south=${bounds.getSouth()}&west=${bounds.getWest()}` +
      `&north=${bounds.getNorth()}&east=${bounds.getEast()}` +
      `&sensor=${sensorType}`;

    const request = beginRequest();
    setLoading(true);
    try {
      const res = await fetch(url, { signal: request.signal });
      if (!request.isCurrent() || !res.ok) return;
      const stations = (await res.json()) as EnvStation[];
      if (!request.isCurrent()) return;
      setStationCount(stations.length);

      const geojson = buildGeoJson(stations);
      publishGeoJson([{ sourceId: ENV_SOURCE_ID, data: geojson }]);
    } catch {
      // silent
    } finally {
      if (request.isLatest()) setLoading(false);
    }
  }, [
    beginRequest,
    env.apiUrl,
    mapRef,
    sensorType,
    publishGeoJson,
    setLoading,
    setStationCount,
    minZoom,
  ]);

  useMapLayerGroup(
    useMemo(
      () => (layerVisible ? environmentGroup(COLOR_SCALES[sensorType], minZoom) : null),
      [layerVisible, sensorType, minZoom],
    ),
  );

  // Showing the overlay or switching sensor fetches the viewport immediately.
  useEffect(() => {
    if (!mapReady) return;
    if (layerVisible) void fetchStations();
    else setStationCount(0);
  }, [mapReady, layerVisible, fetchStations, setStationCount]);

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

      const name = escapeHtml(String(p.name || t("unnamedStation")));
      const model = escapeHtml(String(p.model || ""));
      const lastUp = p.lastUpdated ? escapeHtml(dates.dateTime(String(p.lastUpdated))) : "";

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

      const sensorsHtml = allSensors
        .map(
          (s) =>
            `<div style="display:flex;justify-content:space-between;gap:8px;padding:1px 0">` +
            `<span style="color:var(--omx-overlay-text-secondary)">${escapeHtml(s.sensorType ? t(s.sensorType) : s.title)}</span>` +
            `<span style="font-weight:500">${escapeHtml(`${number.format(s.value)} ${s.unit}`)}</span>` +
            `</div>`,
        )
        .join("");

      const html = `
        <div style="min-width:200px">
          <div style="font-size:14px;font-weight:600;margin-bottom:2px">${name}</div>
          ${model ? `<div style="font-size:11px;color:var(--omx-overlay-text-secondary);margin-bottom:6px">${model}</div>` : ""}
          <div style="font-size:12px;margin-bottom:4px">${sensorsHtml}</div>
          ${lastUp ? `<div style="font-size:11px;color:var(--omx-overlay-text-secondary);margin-bottom:4px">${lastUp}</div>` : ""}
          <div style="font-size:12px;color:var(--omx-overlay-text);border-top:1px solid var(--omx-border-light);padding-top:4px">
            ${buildPopupCreditsHtml(readCapturedContributors(p._mapAttributions) ?? [], {
              ...creditOptionsRef.current,
              dark: document.documentElement.classList.contains("dark"),
            })}
          </div>
        </div>`;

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
