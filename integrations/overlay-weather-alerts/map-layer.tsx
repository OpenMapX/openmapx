"use client";

import {
  ALERT_DISPLAY_MAX_AGE_MS,
  sanitizeUrl,
  serverNow,
  useOverlayExclusion,
} from "@openmapx/core";
import { captureHazardFeatures, readCapturedContributors } from "@openmapx/integration-framework";
import { useIntegrationRegistry } from "@openmapx/integration-framework/react";
import * as maplibregl from "maplibre-gl";
import { useLocale, useTranslations } from "next-intl";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { useMap } from "@/integration-api/map/MapContext";
import { EMPTY_FEATURE_COLLECTION, type MapLayerGroup } from "@/integration-api/map/mapLayerGroup";
import { buildPopupStack, type PopupContent } from "@/integration-api/map/popup";
import { buildPopupCreditsHtml } from "@/integration-api/map/popupCredits";
import { useGeoJsonSourceDataBridge } from "@/integration-api/map/useGeoJsonSourceDataBridge";
import { useMapLayerGroup } from "@/integration-api/map/useMapLayerGroup";
import {
  useMapOverlayInteraction,
  useMapOverlayPopup,
} from "@/integration-api/map/useMapOverlayInteraction";
import { useContributorResolver } from "@/integration-api/overlay/useContributorResolver";
import { useOverlayInForeground } from "@/integration-api/overlay/useOverlayInForeground";
import { useRenderedMapAttributions } from "@/integration-api/overlay/useRenderedMapAttributions";
import { useEnv } from "@/integration-api/runtime/EnvProvider";
import {
  type DateTimeFormatters,
  useDateTimeFormat,
} from "@/integration-api/runtime/useDateTimeFormat";
import { usePopupCreditOptions } from "@/integration-api/runtime/usePopupCreditOptions";
import { ALL_SEVERITIES, useWeatherAlertStore } from "./store";

const SOURCE_ID = "openmapx-weather-alerts-source";
const FILL_LAYER_ID = "openmapx-weather-alerts-fill";
const LINE_LAYER_ID = "openmapx-weather-alerts-outline";
const CIRCLE_LAYER_ID = "openmapx-weather-alerts-points";
const ALL_LAYER_IDS = [FILL_LAYER_ID, LINE_LAYER_ID, CIRCLE_LAYER_ID] as const;
const REFRESH_INTERVAL_MS = 120_000;

/** The route's answer: the alerts as GeoJSON, and the feed ids behind them. */
type AlertCollection = GeoJSON.FeatureCollection & { sources?: unknown };

const NO_ALERTS: AlertCollection = { type: "FeatureCollection", features: [] };

/**
 * When the alert ends: by its publisher's word or, where that is sooner, by the
 * time it may be shown without a newer answer. Neither readable leaves the
 * feed's own time limit in force.
 */
function alertExpiry(properties: GeoJSON.GeoJsonProperties): number {
  const ends = [properties?.expires, properties?.expiresAt].flatMap((value: unknown) => {
    const end = typeof value === "string" ? Date.parse(value) : NaN;
    return Number.isFinite(end) ? [end] : [];
  });
  return ends.length > 0 ? Math.min(...ends) : NaN;
}

export const SEVERITY_COLORS: Record<string, string> = {
  Extreme: "#991b1b",
  Severe: "#ea580c",
  Moderate: "#d97706",
  Minor: "#ca8a04",
  Unknown: "#6b7280",
};

function buildSeverityColorExpr(): maplibregl.ExpressionSpecification {
  return [
    "match",
    ["get", "severity"],
    "Extreme",
    SEVERITY_COLORS.Extreme,
    "Severe",
    SEVERITY_COLORS.Severe,
    "Moderate",
    SEVERITY_COLORS.Moderate,
    "Minor",
    SEVERITY_COLORS.Minor,
    "Unknown",
    SEVERITY_COLORS.Unknown,
    "#6b7280",
  ] as maplibregl.ExpressionSpecification;
}

/** Draws a stronger alert over a weaker one: where areas overlap, and on the border they share. */
const SEVERITY_SORT_KEY = [
  "match",
  ["get", "severity"],
  ...ALL_SEVERITIES.flatMap((severity, index) => [severity, -index]),
  -ALL_SEVERITIES.length,
] as unknown as maplibregl.ExpressionSpecification;

function buildPolygonFilter(active: Set<string>): maplibregl.ExpressionSpecification {
  return [
    "all",
    ["==", ["get", "geometryType"], "polygon"],
    ["in", ["get", "severity"], ["literal", [...active]]],
  ] as maplibregl.ExpressionSpecification;
}

function buildPointFilter(active: Set<string>): maplibregl.ExpressionSpecification {
  return [
    "all",
    ["==", ["get", "geometryType"], "point"],
    ["in", ["get", "severity"], ["literal", [...active]]],
  ] as maplibregl.ExpressionSpecification;
}

function weatherAlertsGroup(activeSeverities: Set<string>): MapLayerGroup {
  return {
    sources: { [SOURCE_ID]: { type: "geojson", data: EMPTY_FEATURE_COLLECTION } },
    layers: [
      {
        id: FILL_LAYER_ID,
        type: "fill",
        source: SOURCE_ID,
        filter: buildPolygonFilter(activeSeverities),
        slot: "area-overlays",
        order: 1,
        layout: { "fill-sort-key": SEVERITY_SORT_KEY },
        paint: {
          "fill-color": buildSeverityColorExpr(),
          "fill-opacity": 0.25,
        },
      },
      {
        id: LINE_LAYER_ID,
        type: "line",
        source: SOURCE_ID,
        filter: buildPolygonFilter(activeSeverities),
        slot: "overlay-lines",
        order: 10,
        layout: { "line-sort-key": SEVERITY_SORT_KEY },
        paint: {
          "line-color": buildSeverityColorExpr(),
          "line-width": ["interpolate", ["linear"], ["zoom"], 3, 1, 8, 2, 12, 3],
          "line-opacity": 0.7,
        },
      },
      {
        id: CIRCLE_LAYER_ID,
        type: "circle",
        source: SOURCE_ID,
        filter: buildPointFilter(activeSeverities),
        slot: "overlay-points",
        order: 24,
        layout: { "circle-sort-key": SEVERITY_SORT_KEY },
        paint: {
          "circle-radius": ["interpolate", ["linear"], ["zoom"], 2, 6, 5, 10, 8, 14],
          "circle-color": buildSeverityColorExpr(),
          "circle-opacity": 0.85,
          "circle-stroke-color": "#ffffff",
          "circle-stroke-width": 1.5,
        },
      },
    ],
  };
}

/** MapLibre hands list properties back as JSON text. */
function stringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value !== "string" || !value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

export interface AlertPopupLabels {
  /** The heading of an alert without a title of its own. */
  untitled: string;
  issued: string;
  issuer: string;
  /** The severity in the reader's language. */
  severityText: string;
  /** The link text of the alert's own page. */
  moreInfo: string;
}

/** The data source an alert came from: its name and its own site (MeteoAlarm's terms ask for a link to it). */
export interface AlertPopupSource {
  name: string;
  url?: string | null;
}

/**
 * The alerts among the clicked features, each once: an area is hit by its fill
 * and by its outline. The strongest come first, then the earliest, as in the
 * place panel.
 */
export function clickedAlerts(
  features: readonly { properties: Record<string, unknown> }[],
): Record<string, unknown>[] {
  const severity = (p: Record<string, unknown>) =>
    (ALL_SEVERITIES as readonly unknown[]).indexOf(p.severity);
  return [...new Map(features.map(({ properties }) => [properties.id, properties])).values()].sort(
    (a, b) =>
      severity(a) - severity(b) || Date.parse(String(a.onset)) - Date.parse(String(b.onset)),
  );
}

export function alertPopupContent(
  p: Record<string, unknown>,
  labels: AlertPopupLabels,
  dataSource: AlertPopupSource,
  dates: Pick<DateTimeFormatters, "dateTime">,
): PopupContent {
  const title = String(p.title || labels.untitled);
  const severity = String(p.severity || "Unknown");
  const sevColor = SEVERITY_COLORS[severity] || SEVERITY_COLORS.Unknown;
  const event = String(p.event || "");
  const areaDesc = String(p.areaDesc || "");
  const time = (value: unknown) => (value ? dates.dateTime(String(value)) : "");
  const onset = time(p.onset);
  const expires = time(p.expires);
  const issued = time(p.sent);
  const issuer = p.senderName ? String(p.senderName) : "";
  const notices = stringList(p.notices);
  // The alert's own page (CAP `web`): for MeteoAlarm the national service's, not MeteoAlarm's.
  const alertUrl = String(p.sourceUrl ?? "");
  const sourceUrl = dataSource.url ?? "";
  // Keep the publisher's full text and instructions together, including line breaks.
  return {
    title,
    subtitle: event !== title ? event : "",
    tags: [{ text: labels.severityText, color: sevColor }],
    facts: [areaDesc, [onset, expires].filter(Boolean).join(" – ")],
    rows: [
      { label: labels.issued, value: issued },
      { label: labels.issuer, value: issuer },
    ],
    text: [p.description, p.instruction].filter(Boolean).join("\n\n"),
    notes: [...notices, sanitizeUrl(sourceUrl) ? "" : dataSource.name],
    links: [
      { label: dataSource.name, href: sourceUrl },
      { label: labels.moreInfo, href: alertUrl },
    ],
  };
}

export function WeatherAlertLayer() {
  const { mapRef, mapReady, styleVersion } = useMap();
  const env = useEnv();
  const locale = useLocale();
  const dates = useDateTimeFormat();
  const registry = useIntegrationRegistry();
  const t = useTranslations("weatherAlerts");
  const layerVisible = useWeatherAlertStore((s) => s.layerVisible);
  const activeSeverities = useWeatherAlertStore((s) => s.activeSeverities);
  const setLoading = useWeatherAlertStore((s) => s.setLoading);
  const setAlertCount = useWeatherAlertStore((s) => s.setAlertCount);
  const setLastUpdated = useWeatherAlertStore((s) => s.setLastUpdated);
  const setUnavailable = useWeatherAlertStore((s) => s.setUnavailable);
  const setPartial = useWeatherAlertStore((s) => s.setPartial);

  const resolveContributors = useContributorResolver();
  useRenderedMapAttributions("weather-alerts", ALL_LAYER_IDS, layerVisible);
  useOverlayExclusion("weather-alerts", layerVisible);

  const { show: showPopup, close: closePopup } = useMapOverlayPopup(layerVisible);
  /** The alerts the popup shows: it closes once one of them is no longer drawn. */
  const openAlertsRef = useRef<Record<string, unknown>[]>([]);
  /** The last successful load and when it arrived; null once it is too old to show. */
  const lastLoadRef = useRef<{ at: number; data: AlertCollection } | null>(null);
  /** The properties published to the source, even while the map worker still returns old hits. */
  const drawnRef = useRef(new Map<unknown, Record<string, unknown>>());
  const clearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { publish: publishGeoJson, beginRequest } = useGeoJsonSourceDataBridge({
    mapRef,
    mapReady,
    styleVersion,
    visible: layerVisible,
  });

  // Redraw at the next alert expiry or the original feed deadline, whichever
  // comes first. Focus, failed requests and redraws never extend that deadline.
  const expireStale = useCallback(
    function redraw() {
      const last = lastLoadRef.current;
      if (!last) return;
      if (clearTimerRef.current !== null) clearTimeout(clearTimerRef.current);
      // How old the load is goes by this device's clock, when an alert ends by the server's.
      let wait = last.at + ALERT_DISPLAY_MAX_AGE_MS + 1 - Date.now();
      const now = serverNow();
      const drawn = drawnRef.current;
      drawn.clear();
      let current = NO_ALERTS;
      if (wait > 0) {
        const features = last.data.features.filter(({ properties }) => {
          const expires = alertExpiry(properties);
          if (!properties || expires <= now) return false;
          if (expires - now < wait) wait = expires - now;
          drawn.set(properties.id, properties);
          return true;
        });
        current = { ...last.data, features };
        clearTimerRef.current = setTimeout(redraw, wait);
      } else {
        lastLoadRef.current = null;
      }
      publishGeoJson([{ sourceId: SOURCE_ID, data: current }]);
      setAlertCount(current.features.length);
      if (
        openAlertsRef.current.some(({ id, sent, severity, expires }) => {
          const alert = drawn.get(id);
          return (
            !alert ||
            alert.sent !== sent ||
            alert.severity !== severity ||
            alert.expires !== expires
          );
        })
      ) {
        closePopup();
        openAlertsRef.current = [];
      }
    },
    [publishGeoJson, setAlertCount, closePopup],
  );

  const fetchAlerts = useCallback(async () => {
    const map = mapRef.current;
    if (!map) return;

    const url = `${env.apiUrl}/api/integrations/overlay-weather-alerts/events?lang=${encodeURIComponent(locale)}`;

    const request = beginRequest();
    setLoading(true);
    try {
      const res = await fetch(url, { signal: request.signal });
      if (!request.isCurrent()) return;
      if (!res.ok) {
        setUnavailable(true);
        expireStale();
        return;
      }
      const data = (await res.json()) as AlertCollection;
      if (!request.isCurrent()) return;
      const captured = captureHazardFeatures(data, resolveContributors, (feature) =>
        Array.isArray(feature.properties?.sources) ? feature.properties.sources : [],
      );
      const at = Date.now();
      lastLoadRef.current = { at, data: captured };
      setUnavailable(false);
      setPartial((data as { partial?: unknown }).partial === true);
      setLastUpdated(at);
      expireStale();
    } catch {
      // A network failure is a failed refresh; an aborted request is not.
      if (request.isCurrent()) {
        setUnavailable(true);
        expireStale();
      }
    } finally {
      if (request.isLatest()) setLoading(false);
    }
  }, [
    beginRequest,
    env.apiUrl,
    expireStale,
    locale,
    resolveContributors,
    mapRef,
    setLoading,
    setLastUpdated,
    setUnavailable,
    setPartial,
  ]);

  useMapLayerGroup(
    useMemo(
      () => (layerVisible ? weatherAlertsGroup(activeSeverities) : null),
      [layerVisible, activeSeverities],
    ),
  );

  // Showing the overlay or changing the language fetches immediately; hiding it
  // forgets the last load so a later show never draws alerts past the bound.
  useEffect(() => {
    if (!mapReady) return;
    if (layerVisible) {
      // The fetch handles its own failures and loading state.
      void fetchAlerts();
    } else {
      lastLoadRef.current = null;
      drawnRef.current.clear();
      openAlertsRef.current = [];
      if (clearTimerRef.current !== null) clearTimeout(clearTimerRef.current);
      setAlertCount(0);
    }
  }, [mapReady, layerVisible, fetchAlerts, setAlertCount]);

  // A hidden severity takes its open popup with it.
  useEffect(() => {
    if (openAlertsRef.current.some(({ severity }) => !activeSeverities.has(String(severity)))) {
      closePopup();
      openAlertsRef.current = [];
    }
  }, [activeSeverities, closePopup]);

  useEffect(
    () => () => {
      if (clearTimerRef.current !== null) clearTimeout(clearTimerRef.current);
    },
    [],
  );

  // Auto-refresh
  const inForeground = useOverlayInForeground(layerVisible);
  useEffect(() => {
    if (!inForeground) return;
    const interval = setInterval(() => {
      // A refresh that never answers must not keep old alerts up either.
      expireStale();
      void fetchAlerts();
    }, REFRESH_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [inForeground, fetchAlerts, expireStale]);

  // A tab that slept or lost focus may hold alerts past the bound: drop them at once, and
  // refetch as soon as the tab is visible again.
  useEffect(() => {
    if (!layerVisible) return;
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;
      expireStale();
      void fetchAlerts();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("focus", expireStale);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("focus", expireStale);
    };
  }, [layerVisible, fetchAlerts, expireStale]);

  // Click popup
  const creditOptions = usePopupCreditOptions();
  useMapOverlayInteraction({
    id: "overlay-weather-alerts",
    layerIds: [...ALL_LAYER_IDS],
    priority: 20,
    enabled: layerVisible,
    // A worker can still return an old tile before the expiry timer runs.
    // Reject it before choosing the overlay so the one underneath can open.
    acceptFeature: ({ properties }) => {
      const last = lastLoadRef.current;
      if (!last || Date.now() - last.at > ALERT_DISPLAY_MAX_AGE_MS) return false;
      const alert = drawnRef.current.get(properties.id);
      if (!alert || alert.sent !== properties.sent || !activeSeverities.has(String(alert.severity)))
        return false;
      const expires = alertExpiry(alert);
      return !Number.isFinite(expires) || expires > serverNow();
    },
    onClick: ({ event, features }) => {
      const hits = features.flatMap((feature) => {
        const alert = drawnRef.current.get(feature.properties.id);
        return alert ? [{ properties: alert }] : [];
      });
      const top = features[0]?.geometry;
      if (!top) return;
      const alerts = clickedAlerts(hits);

      // A single point has one place to open at; everything else opens where it was clicked.
      const coords: [number, number] =
        top.type === "Point"
          ? (top.coordinates as [number, number])
          : [event.lngLat.lng, event.lngLat.lat];

      const captured = alerts.map((p) => readCapturedContributors(p._mapAttributions));
      const contents = alerts.map((p, index) => {
        const sourceId = String(p.source ?? "");
        const uncredited = captured[index] === undefined;
        const dataSource = uncredited ? registry.findDataSource(sourceId) : undefined;
        return alertPopupContent(
          p,
          {
            untitled: t("untitled"),
            issued: t("issued"),
            issuer: t("issuer"),
            severityText: t(String(p.severity || "Unknown")),
            moreInfo: t("moreInfo"),
          },
          { name: uncredited ? (dataSource?.name ?? sourceId) : "", url: dataSource?.url },
          dates,
        );
      });
      const html = buildPopupStack(contents, t("alertsShowing", { count: alerts.length }));
      const credits = captured.flatMap((contributors) => contributors ?? []);

      showPopup(
        new maplibregl.Popup({
          closeButton: true,
          maxWidth: "320px",
          className: "omx-popup",
        })
          .setLngLat(coords)
          .setHTML(html + buildPopupCreditsHtml(credits, creditOptions)),
      );
      openAlertsRef.current = alerts;
    },
  });

  return null;
}
