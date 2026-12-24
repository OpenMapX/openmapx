"use client";

import { useOverlayExclusion } from "@openmapx/core";
import { readCapturedContributors } from "@openmapx/integration-framework";
import * as maplibregl from "maplibre-gl";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useEffectEvent, useMemo } from "react";
import { useMap } from "@/integration-api/map/MapContext";
import type { MapLayerGroup } from "@/integration-api/map/mapLayerGroup";
import { buildPopup } from "@/integration-api/map/popup";
import {
  buildPopupCreditsHtml,
  type PopupCreditsOptions,
} from "@/integration-api/map/popupCredits";
import { useMapLayerGroup } from "@/integration-api/map/useMapLayerGroup";
import {
  useMapOverlayInteraction,
  useMapOverlayPopup,
} from "@/integration-api/map/useMapOverlayInteraction";
import { useRenderedMapAttributions } from "@/integration-api/overlay/useRenderedMapAttributions";
import {
  type DateTimeFormatters,
  useDateTimeFormat,
} from "@/integration-api/runtime/useDateTimeFormat";
import { usePopupCreditOptions } from "@/integration-api/runtime/usePopupCreditOptions";

import { useAirQualityStore } from "./store";
import { MONITOR_MIN_ZOOM, MONITOR_SOURCE_ID, useMonitorStations } from "./use-monitor-stations";

export const MONITOR_LAYER_ID = "openmapx-air-quality-monitor-circles";

export const CIVIDIS_CONCENTRATION_EXPRESSION = [
  "interpolate",
  ["linear"],
  ["get", "value"],
  0,
  "#00204c",
  10,
  "#193f63",
  25,
  "#4f5f6d",
  50,
  "#8d8567",
  75,
  "#c8ad53",
  100,
  "#fee838",
] as const;

type Freshness = "fresh" | "stale" | "unknown";
type Quality = "regulatory-certified" | "quality-assured" | "preliminary" | "estimated" | "unknown";
type StationClass = "reference" | "regulatory" | "indicative" | "low-cost" | "unknown";

export interface MonitorPopupLabels {
  concentration: string;
  observed: string;
  interval: string;
  freshness: string;
  quality: string;
  stationClass: string;
  completeness: string;
  provider: string;
  sources: string;
  owner: string;
  mobile: string;
  fixed: string;
  estimated: string;
  gapFilled: string;
  unknown: string;
  freshnessValues: Record<Freshness, string>;
  qualityValues: Record<Quality, string>;
  stationClassValues: Record<StationClass, string>;
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function booleanValue(value: unknown): boolean {
  return value === true || value === "true" || value === 1 || value === "1";
}

function sourceIds(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  if (typeof value !== "string" || value === "") return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    if (Array.isArray(parsed))
      return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    // MapLibre may expose a simple comma-separated string for array properties.
  }
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function pollutantSymbol(value: string): string {
  switch (value) {
    case "pm25":
      return "PM₂.₅";
    case "pm10":
      return "PM₁₀";
    case "o3":
      return "O₃";
    case "no2":
      return "NO₂";
    case "so2":
      return "SO₂";
    case "co":
      return "CO";
    case "nh3":
      return "NH₃";
    case "no":
      return "NO";
    default:
      return "?";
  }
}

function unitText(value: string): string {
  switch (value) {
    case "ug/m3":
      return "µg/m³";
    case "mg/m3":
      return "mg/m³";
    case "ppb":
    case "ppm":
      return value;
    default:
      return "—";
  }
}

function knownValue<T extends string>(value: unknown, values: Record<T, string>, fallback: string) {
  return typeof value === "string" && value in values ? values[value as T] : fallback;
}

export function buildMonitorPopupHtml(
  properties: Record<string, unknown>,
  labels: MonitorPopupLabels,
  locale: string,
  dateTime: DateTimeFormatters["dateTime"],
  options: PopupCreditsOptions = {},
): string {
  const numericValue = Number(properties.value);
  const value = Number.isFinite(numericValue)
    ? new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(numericValue)
    : labels.unknown;
  const completeness = Number(properties.completenessPercent);
  const evidenceFlags = [
    booleanValue(properties.estimated) ? labels.estimated : "",
    booleanValue(properties.gapFilled) ? labels.gapFilled : "",
  ].filter(Boolean);
  const receipts =
    readCapturedContributors(properties._mapAttributions) ??
    readCapturedContributors(properties.contributors);
  const stationClass = knownValue(
    properties.stationClass,
    labels.stationClassValues,
    labels.unknown,
  );
  const mobile = booleanValue(properties.mobile) ? labels.mobile : labels.fixed;
  const formatInstant = (value: unknown) =>
    typeof value === "string" ? dateTime(value) || labels.unknown : labels.unknown;
  const interval = `${formatInstant(properties.intervalStart)} – ${formatInstant(properties.intervalEnd)}`;

  return buildPopup(
    {
      title: stringValue(properties.name) || labels.unknown,
      figure: { text: `${value} ${unitText(stringValue(properties.unit))}` },
      subtitle: `${pollutantSymbol(stringValue(properties.pollutant))} · ${labels.concentration}`,
      rows: [
        {
          label: labels.observed,
          value: formatInstant(properties.observedAt),
        },
        { label: labels.interval, value: interval },
        {
          label: labels.freshness,
          value: knownValue(properties.freshness, labels.freshnessValues, labels.unknown),
        },
        {
          label: labels.quality,
          value: knownValue(properties.qualityStatus, labels.qualityValues, labels.unknown),
        },
        { label: labels.stationClass, value: `${stationClass} · ${mobile}` },
        {
          label: labels.completeness,
          value: Number.isFinite(completeness) ? `${completeness}%` : labels.unknown,
        },
        { label: labels.quality, value: evidenceFlags.join(" · ") },
        { label: labels.provider, value: stringValue(properties.providerId) || labels.unknown },
        { label: labels.owner, value: stringValue(properties.owner) || labels.unknown },
        {
          label: labels.sources,
          value:
            receipts === undefined
              ? sourceIds(properties.sourceIds).join(", ") || labels.unknown
              : "",
        },
      ],
    },
    receipts === undefined ? "" : buildPopupCreditsHtml(receipts, options),
  );
}

function popupLabels(t: ReturnType<typeof useTranslations>): MonitorPopupLabels {
  return {
    concentration: t("popup.concentration"),
    observed: t("popup.observed"),
    interval: t("popup.interval"),
    freshness: t("popup.freshness"),
    quality: t("popup.quality"),
    stationClass: t("popup.stationClass"),
    completeness: t("popup.completeness"),
    provider: t("popup.provider"),
    sources: t("popup.sources"),
    owner: t("popup.owner"),
    mobile: t("popup.mobile"),
    fixed: t("popup.fixed"),
    estimated: t("popup.estimated"),
    gapFilled: t("popup.gapFilled"),
    unknown: t("popup.unknown"),
    freshnessValues: {
      fresh: t("freshness.fresh"),
      stale: t("freshness.stale"),
      unknown: t("freshness.unknown"),
    },
    qualityValues: {
      "regulatory-certified": t("quality.regulatoryCertified"),
      "quality-assured": t("quality.qualityAssured"),
      preliminary: t("quality.preliminary"),
      estimated: t("quality.estimated"),
      unknown: t("quality.unknown"),
    },
    stationClassValues: {
      reference: t("stationClass.reference"),
      regulatory: t("stationClass.regulatory"),
      indicative: t("stationClass.indicative"),
      "low-cost": t("stationClass.lowCost"),
      unknown: t("stationClass.unknown"),
    },
  };
}

/** Monitors are points, so they win over area overlays beneath them. */
const MONITOR_INTERACTION_PRIORITY = 50;

export function AirQualityLayer() {
  const { mapRef, mapReady } = useMap();
  const t = useTranslations("airQualityMap");
  const locale = useLocale();
  const { dateTime } = useDateTimeFormat();
  const layerVisible = useAirQualityStore((state) => state.layerVisible);
  const mode = useAirQualityStore((state) => state.mode);
  const monitorsActive = layerVisible && mode.kind === "monitors";
  const labels = useMemo(() => popupLabels(t), [t]);
  const popup = useMapOverlayPopup(monitorsActive);
  const creditOptions = usePopupCreditOptions();

  useMonitorStations();
  useOverlayExclusion("air-quality", layerVisible);
  useRenderedMapAttributions("air-quality", [MONITOR_LAYER_ID], monitorsActive);

  const group = useMemo<MapLayerGroup | null>(
    () =>
      monitorsActive
        ? {
            sources: {
              [MONITOR_SOURCE_ID]: {
                type: "geojson" as const,
                data: { type: "FeatureCollection" as const, features: [] },
              },
            },
            layers: [
              {
                id: MONITOR_LAYER_ID,
                type: "circle" as const,
                source: MONITOR_SOURCE_ID,
                minzoom: MONITOR_MIN_ZOOM,
                slot: "overlay-points" as const,
                order: 0,
                paint: {
                  "circle-radius": [
                    "interpolate",
                    ["linear"],
                    ["min", ["get", "value"], 100],
                    0,
                    5,
                    100,
                    14,
                  ],
                  "circle-color":
                    CIVIDIS_CONCENTRATION_EXPRESSION as unknown as maplibregl.ExpressionSpecification,
                  "circle-opacity": [
                    "match",
                    ["get", "freshness"],
                    "fresh",
                    0.82,
                    "stale",
                    0.42,
                    0.6,
                  ],
                  "circle-stroke-color": "#ffffff",
                  "circle-stroke-opacity": 0.9,
                  "circle-stroke-width": [
                    "match",
                    ["get", "stationClass"],
                    "reference",
                    2.5,
                    "regulatory",
                    2,
                    "indicative",
                    1.5,
                    "low-cost",
                    0.75,
                    1,
                  ],
                },
              },
            ],
          }
        : null,
    [monitorsActive],
  );
  useMapLayerGroup(group);

  const openFeature = (feature: maplibregl.MapGeoJSONFeature) => {
    if (feature.geometry.type !== "Point") return;
    popup.show(
      new maplibregl.Popup({ closeButton: true, maxWidth: "300px", className: "omx-popup" })
        .setLngLat(feature.geometry.coordinates as [number, number])
        .setHTML(
          buildMonitorPopupHtml(
            feature.properties as Record<string, unknown>,
            labels,
            locale,
            dateTime,
            {
              ...creditOptions,
              dark: document.documentElement.classList.contains("dark"),
            },
          ),
        ),
    );
  };
  useMapOverlayInteraction({
    id: "air-quality",
    layerIds: [MONITOR_LAYER_ID],
    priority: MONITOR_INTERACTION_PRIORITY,
    enabled: monitorsActive,
    onClick: ({ features }) => {
      const feature = features[0];
      if (feature) openFeature(feature);
    },
  });

  // Keyboard users open the monitor under the map centre.
  const openCentredMonitor = useEffectEvent((event: KeyboardEvent) => {
    const map = mapRef.current;
    if (!map || (event.key !== "Enter" && event.key !== " ")) return;
    const feature = map.queryRenderedFeatures(map.project(map.getCenter()), {
      layers: [MONITOR_LAYER_ID],
    })[0];
    if (!feature) return;
    event.preventDefault();
    openFeature(feature);
  });
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady || !monitorsActive) return;
    const canvas = map.getCanvasContainer();
    canvas.addEventListener("keydown", openCentredMonitor);
    return () => canvas.removeEventListener("keydown", openCentredMonitor);
  }, [mapReady, mapRef, monitorsActive]);

  return null;
}

export default AirQualityLayer;
