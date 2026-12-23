"use client";

import { escapeHtml, formatRelativeTime, sanitizeUrl, useOverlayExclusion } from "@openmapx/core";
import { captureHazardFeatures, readCapturedContributors } from "@openmapx/integration-framework";
import * as maplibregl from "maplibre-gl";
import { useLocale, useTranslations } from "next-intl";
import { useCallback, useEffect, useMemo, useState } from "react";
import { createHeatmapPaint } from "@/integration-api/map/heatmapLayer";
import { useMap } from "@/integration-api/map/MapContext";
import { EMPTY_FEATURE_COLLECTION, type MapLayerGroup } from "@/integration-api/map/mapLayerGroup";
import { buildPopupCreditsHtml } from "@/integration-api/map/popupCredits";
import { useGeoJsonSourceDataBridge } from "@/integration-api/map/useGeoJsonSourceDataBridge";
import { useMapLayerGroup } from "@/integration-api/map/useMapLayerGroup";
import {
  useMapOverlayInteraction,
  useMapOverlayPopup,
} from "@/integration-api/map/useMapOverlayInteraction";
import { repeatInForeground } from "@/integration-api/overlay/repeatInForeground";
import { useContributorResolver } from "@/integration-api/overlay/useContributorResolver";
import { useRenderedMapAttributions } from "@/integration-api/overlay/useRenderedMapAttributions";
import { useEnv } from "@/integration-api/runtime/EnvProvider";
import { usePopupCreditOptions } from "@/integration-api/runtime/usePopupCreditOptions";
import { useEarthquakeStore } from "./store";

const SOURCE_ID = "openmapx-earthquakes-source";
const CIRCLE_LAYER_ID = "openmapx-earthquakes-circles";
const HEATMAP_LAYER_ID = "openmapx-earthquakes-heatmap";
const PULSE_LAYER_ID = "openmapx-earthquakes-pulse";

/** Earthquakes younger than this pulse. */
const PULSE_MAX_AGE_MS = 3_600_000;
const PULSE_DURATION_MS = 2000;
const PULSE_WIDTH_PX = 14;

function scaledMagRadius(factor: number): maplibregl.ExpressionSpecification {
  return [
    "interpolate",
    ["exponential", 2],
    ["get", "mag"],
    0,
    2 * factor,
    2,
    3 * factor,
    3,
    5 * factor,
    4,
    8 * factor,
    5,
    13 * factor,
    6,
    20 * factor,
    7,
    30 * factor,
    8,
    42 * factor,
  ];
}

/** Zoom-based radius: top-level zoom interpolation with magnitude sub-expressions at each stop. */
const CIRCLE_RADIUS_EXPR: maplibregl.ExpressionSpecification = [
  "interpolate",
  ["linear"],
  ["zoom"],
  2,
  scaledMagRadius(0.6),
  5,
  scaledMagRadius(1.0),
  8,
  scaledMagRadius(1.4),
  12,
  scaledMagRadius(2.0),
];

const DEPTH_COLORS: [number, string][] = [
  [0, "#ff4500"],
  [33, "#ff8c00"],
  [70, "#ffd700"],
  [150, "#32cd32"],
  [300, "#1e90ff"],
  [500, "#8b00ff"],
];

const RECENCY_COLORS: [number, string][] = [
  [0, "#ef4444"],
  [3_600_000, "#f97316"],
  [86_400_000, "#eab308"],
  [604_800_000, "#94a3b8"],
];

function circleColorExpr(mode: "depth" | "recency"): maplibregl.ExpressionSpecification {
  return mode === "depth"
    ? ["interpolate", ["linear"], ["get", "depth"], ...DEPTH_COLORS.flat()]
    : ["interpolate", ["linear"], ["get", "ageMs"], ...RECENCY_COLORS.flat()];
}

type MagnitudeBand = readonly [threshold: number, label: string, color: string];

const MAG_SEVERITY: readonly [MagnitudeBand, ...MagnitudeBand[]] = [
  [0, "Micro", "#94a3b8"],
  [2.0, "Minor", "#22c55e"],
  [4.0, "Light", "#eab308"],
  [5.0, "Moderate", "#f97316"],
  [6.0, "Strong", "#ef4444"],
  [7.0, "Major", "#dc2626"],
  [8.0, "Great", "#7f1d1d"],
];

function magColor(mag: number): string {
  let color = MAG_SEVERITY[0][2];
  for (const [threshold, , c] of MAG_SEVERITY) {
    if (mag >= threshold) color = c;
  }
  return color;
}

function magSeverityLabel(mag: number): string {
  let label = MAG_SEVERITY[0][1];
  for (const [threshold, l] of MAG_SEVERITY) {
    if (mag >= threshold) label = l;
  }
  return label;
}

function depthLabel(depth: number): string {
  if (depth < 70) return "Shallow";
  if (depth < 300) return "Intermediate";
  return "Deep";
}

export function buildEarthquakePopupHtml(
  p: Record<string, string | number>,
  t: (key: string) => string,
  locale: string,
): string {
  const mag = Number(p.mag ?? 0);
  const depth = Number(p.depth ?? 0);
  const severity = magSeverityLabel(mag);
  const color = magColor(mag);
  const age = Number(p.ageMs ?? 0);
  const time = Number(p.time ?? 0);
  const place = escapeHtml(String(p.place || t("unknownLocation")));
  const felt = p.felt ? escapeHtml(String(p.felt)) : null;
  const alert = p.alert && p.alert !== "null" ? escapeHtml(String(p.alert)) : null;
  const tsunami = Number(p.tsunami ?? 0);
  const url = sanitizeUrl(String(p.url || ""));
  const dateStr = time
    ? new Date(time).toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        timeZoneName: "short",
      })
    : "";

  const alertBadge = alert
    ? `<span style="display:inline-block;background:${alert === "red" ? "#dc2626" : alert === "orange" ? "#f97316" : alert === "yellow" ? "#eab308" : "#22c55e"};color:${alert === "yellow" || alert === "green" ? "#000" : "#fff"};font-size:11px;padding:1px 6px;border-radius:3px;font-weight:600;text-transform:capitalize">${alert}</span>`
    : "";

  const details = [
    `<div style="font-size:12px;color:#666">${t("depth")}: ${depth.toFixed(1)} km (${depthLabel(depth)})</div>`,
    `<div style="font-size:12px;color:#666">${t("time")}: ${formatRelativeTime(time || Date.now() - age, { locale })} (${dateStr})</div>`,
    felt
      ? `<div style="font-size:12px;color:#666">${t("felt")}: ${felt} ${t("reports")}</div>`
      : "",
    alertBadge
      ? `<div style="font-size:12px;color:#666;margin-top:2px">${t("alert")}: ${alertBadge}</div>`
      : "",
    tsunami
      ? `<div style="font-size:12px;color:#b91c1c;font-weight:600">${t("tsunamiFlag")}</div>`
      : "",
  ]
    .filter(Boolean)
    .join("");

  return `<div style="font-family:'Plus Jakarta Sans',Arial,sans-serif;min-width:220px;padding-right:18px">
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px">
          <span style="display:inline-flex;align-items:center;justify-content:center;background:${color};color:#fff;font-weight:700;font-size:18px;border-radius:6px;min-width:48px;height:36px;padding:0 8px">M ${mag.toFixed(1)}</span>
          <div>
            <div style="font-size:12px;color:#666">${severity}</div>
          </div>
        </div>
        <div style="font-size:13px;font-weight:600;margin-bottom:6px">${place}</div>
        ${details}
        ${url ? `<div style="margin-top:6px;font-size:12px"><a href="${url}" target="_blank" rel="noreferrer" style="color:#1a73e8;text-decoration:none">${t("viewEventPage")} →</a></div>` : ""}
      </div>`;
}

function earthquakesGroup(colorMode: "depth" | "recency", showHeatmap: boolean): MapLayerGroup {
  return {
    sources: { [SOURCE_ID]: { type: "geojson", data: EMPTY_FEATURE_COLLECTION } },
    layers: [
      ...(showHeatmap
        ? [
            {
              id: HEATMAP_LAYER_ID,
              type: "heatmap" as const,
              source: SOURCE_ID,
              slot: "overlay-heat" as const,
              order: 1,
              paint: createHeatmapPaint("mag", 8),
            },
          ]
        : []),
      {
        id: CIRCLE_LAYER_ID,
        type: "circle",
        source: SOURCE_ID,
        slot: "overlay-points",
        order: 2,
        paint: {
          "circle-radius": CIRCLE_RADIUS_EXPR,
          "circle-color": circleColorExpr(colorMode),
          "circle-opacity": 0.85,
          "circle-stroke-color": "#ffffff",
          "circle-stroke-width": 1.5,
        },
      },
      // A ring that grows out of recent events. Only its stroke is animated: the
      // stroke has one value for the whole layer, so a frame changes a uniform,
      // while a new radius expression would lay out the source again each time.
      {
        id: PULSE_LAYER_ID,
        type: "circle",
        source: SOURCE_ID,
        filter: ["<", ["get", "ageMs"], PULSE_MAX_AGE_MS],
        slot: "overlay-points",
        order: 3,
        paint: {
          "circle-radius": CIRCLE_RADIUS_EXPR,
          "circle-color": "#ef4444",
          "circle-opacity": 0,
          "circle-stroke-color": "#ef4444",
          "circle-stroke-width": 0,
          "circle-stroke-width-transition": { duration: 0 },
          "circle-stroke-opacity": 0,
          "circle-stroke-opacity-transition": { duration: 0 },
        },
      },
    ],
  };
}

/**
 * Animate the pulse layer until the returned stop function runs. Frames skip
 * while the layer is absent, so the pulse resumes once a style rebuild puts it back.
 */
function startPulseAnimation(map: maplibregl.Map): () => void {
  const start = performance.now();

  function frame(now: number) {
    if (map.getLayer(PULSE_LAYER_ID)) {
      const elapsed = ((now - start) % PULSE_DURATION_MS) / PULSE_DURATION_MS;
      map.setPaintProperty(PULSE_LAYER_ID, "circle-stroke-width", PULSE_WIDTH_PX * elapsed);
      map.setPaintProperty(PULSE_LAYER_ID, "circle-stroke-opacity", 0.6 * (1 - elapsed));
    }
    frameId = requestAnimationFrame(frame);
  }

  let frameId = requestAnimationFrame(frame);
  return () => cancelAnimationFrame(frameId);
}

export function EarthquakeLayer() {
  const { mapRef, mapReady, styleVersion } = useMap();
  const env = useEnv();
  const locale = useLocale();
  const layerVisible = useEarthquakeStore((s) => s.layerVisible);
  const resolveContributors = useContributorResolver();
  useRenderedMapAttributions(
    "earthquakes",
    [CIRCLE_LAYER_ID, HEATMAP_LAYER_ID, PULSE_LAYER_ID],
    layerVisible,
  );
  const timeRange = useEarthquakeStore((s) => s.timeRange);
  const minMagnitude = useEarthquakeStore((s) => s.minMagnitude);
  const colorMode = useEarthquakeStore((s) => s.colorMode);
  const showHeatmap = useEarthquakeStore((s) => s.showHeatmap);
  const setLoading = useEarthquakeStore((s) => s.setLoading);
  const setLastUpdated = useEarthquakeStore((s) => s.setLastUpdated);
  const setUnavailable = useEarthquakeStore((s) => s.setUnavailable);
  useOverlayExclusion("earthquakes", layerVisible);
  const t = useTranslations("earthquakes");
  const popup = useMapOverlayPopup(layerVisible);
  const [hasRecentEvent, setHasRecentEvent] = useState(false);
  const { publish: publishGeoJson, beginRequest } = useGeoJsonSourceDataBridge({
    mapRef,
    mapReady,
    styleVersion,
    visible: layerVisible,
  });

  const fetchEarthquakes = useCallback(async () => {
    const map = mapRef.current;
    if (!map) return;

    const { apiUrl } = env;
    const url = `${apiUrl}/api/integrations/overlay-earthquakes/earthquakes?timeRange=${timeRange}&minMagnitude=${minMagnitude}&lang=${encodeURIComponent(locale)}`;

    const request = beginRequest();
    setLoading(true);
    try {
      const res = await fetch(url, { signal: request.signal });
      if (!request.isCurrent()) return;
      if (!res.ok) {
        setUnavailable(true);
        return;
      }
      const data: GeoJSON.FeatureCollection = await res.json();
      if (!request.isCurrent()) return;

      const captured = captureHazardFeatures(data, resolveContributors, (feature) =>
        Array.isArray(feature.properties?.sources) ? feature.properties.sources : [],
      );
      publishGeoJson([{ sourceId: SOURCE_ID, data: captured }]);
      setHasRecentEvent(
        captured.features.some((feature) => Number(feature.properties?.ageMs) < PULSE_MAX_AGE_MS),
      );
      setUnavailable(false);
      setLastUpdated(Date.now());
    } catch {
      // A network failure leaves the layer as it was; an aborted request says nothing.
      if (request.isCurrent()) setUnavailable(true);
    } finally {
      if (request.isLatest()) setLoading(false);
    }
  }, [
    resolveContributors,
    beginRequest,
    env,
    locale,
    mapRef,
    timeRange,
    minMagnitude,
    publishGeoJson,
    setLoading,
    setLastUpdated,
    setUnavailable,
  ]);

  useMapLayerGroup(
    useMemo(
      () => (layerVisible ? earthquakesGroup(colorMode, showHeatmap) : null),
      [layerVisible, colorMode, showHeatmap],
    ),
  );

  // Showing the overlay or changing a filter or the language fetches immediately.
  useEffect(() => {
    if (!mapReady || !layerVisible) return;
    // The fetch handles its own failures and loading state.
    void fetchEarthquakes();
  }, [mapReady, layerVisible, fetchEarthquakes]);

  useEffect(() => {
    const map = mapRef.current;
    // The animation redraws the map on every frame, so it needs something to show.
    if (!map || !mapReady || !layerVisible || !hasRecentEvent) return;
    return startPulseAnimation(map);
  }, [mapRef, mapReady, layerVisible, hasRecentEvent]);

  // Auto-refresh
  useEffect(() => {
    if (!layerVisible) return;

    const intervals: Record<string, number> = {
      hour: 60_000,
      day: 120_000,
      week: 300_000,
      month: 600_000,
    };

    return repeatInForeground(() => void fetchEarthquakes(), intervals[timeRange] ?? 300_000);
  }, [layerVisible, timeRange, fetchEarthquakes]);

  // Click popup
  const creditOptions = usePopupCreditOptions();
  useMapOverlayInteraction({
    id: "overlay-earthquakes",
    layerIds: [CIRCLE_LAYER_ID],
    priority: 50,
    enabled: layerVisible,
    onClick: ({ features }) => {
      const f = features[0];
      if (!f) return;
      const p = f.properties as Record<string, string | number>;
      const coords = (f.geometry as { coordinates: number[] }).coordinates as [number, number];
      const html = buildEarthquakePopupHtml(p, t, locale);

      popup.show(
        new maplibregl.Popup({
          closeButton: true,
          maxWidth: "300px",
          className: "omx-popup",
        })
          .setLngLat(coords)
          .setHTML(
            html +
              buildPopupCreditsHtml(
                readCapturedContributors(p._mapAttributions) ?? [],
                creditOptions,
              ),
          ),
      );
    },
  });

  return null;
}
