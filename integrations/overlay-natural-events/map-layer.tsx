"use client";

import { sanitizeUrl, useOverlayExclusion } from "@openmapx/core";
import { captureHazardFeatures, readCapturedContributors } from "@openmapx/integration-framework";
import { useIntegrationRegistry } from "@openmapx/integration-framework/react";
import * as maplibregl from "maplibre-gl";
import { useLocale, useTranslations } from "next-intl";
import { useCallback, useEffect, useMemo } from "react";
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
import { repeatInForeground } from "@/integration-api/overlay/repeatInForeground";
import { useContributorResolver } from "@/integration-api/overlay/useContributorResolver";
import { useFeaturesUntilDeadline } from "@/integration-api/overlay/useFeaturesUntilDeadline";
import { useRenderedMapAttributions } from "@/integration-api/overlay/useRenderedMapAttributions";
import { useEnv } from "@/integration-api/runtime/EnvProvider";
import { useDateTimeFormat } from "@/integration-api/runtime/useDateTimeFormat";
import { usePopupCreditOptions } from "@/integration-api/runtime/usePopupCreditOptions";
import { ALL_CATEGORIES, useNaturalEventStore } from "./store";

const SOURCE_ID = "openmapx-natural-events-source";
const CIRCLE_LAYER_ID = "openmapx-natural-events-circles";
const REFRESH_INTERVAL_MS = 900_000; // 15 minutes

export const CATEGORY_COLORS: Record<string, string> = {
  volcanoes: "#e53935",
  severeStorms: "#7b1fa2",
  floods: "#1565c0",
  landslides: "#6d4c41",
  seaLakeIce: "#4dd0e1",
  drought: "#f9a825",
  dustHaze: "#bcaaa4",
};

const ALERT_STROKE_COLORS: Record<string, string> = {
  red: "#d50000",
  orange: "#ff6d00",
};

function buildColorExpr(): maplibregl.ExpressionSpecification {
  // Accumulate into `unknown[]` and cast once, the shape the other overlays
  // use: a match expression built from a variable number of cases can't be
  // spread into the fixed tuple `ExpressionSpecification` describes.
  const expr: unknown[] = ["match", ["get", "categoryId"]];
  for (const [id, color] of Object.entries(CATEGORY_COLORS)) {
    expr.push(id, color);
  }
  expr.push("#78909c");
  return expr as maplibregl.ExpressionSpecification;
}

function buildStrokeColorExpr(): maplibregl.ExpressionSpecification {
  return [
    "match",
    ["get", "alertLevel"],
    "red",
    ALERT_STROKE_COLORS.red,
    "orange",
    ALERT_STROKE_COLORS.orange,
    "#ffffff",
  ] as maplibregl.ExpressionSpecification;
}

function buildStrokeWidthExpr(): maplibregl.ExpressionSpecification {
  return [
    "interpolate",
    ["linear"],
    ["zoom"],
    2,
    [
      "case",
      ["==", ["get", "alertLevel"], "red"],
      2.5,
      ["==", ["get", "alertLevel"], "orange"],
      2,
      1,
    ],
    8,
    [
      "case",
      ["==", ["get", "alertLevel"], "red"],
      4,
      ["==", ["get", "alertLevel"], "orange"],
      3,
      2,
    ],
  ] as maplibregl.ExpressionSpecification;
}

function buildFilterExpr(active: Set<string>): maplibregl.ExpressionSpecification {
  return [
    "in",
    ["get", "categoryId"],
    ["literal", [...active]],
  ] as maplibregl.ExpressionSpecification;
}

function naturalEventsGroup(activeCategories: Set<string>): MapLayerGroup {
  return {
    sources: { [SOURCE_ID]: { type: "geojson", data: EMPTY_FEATURE_COLLECTION } },
    layers: [
      {
        id: CIRCLE_LAYER_ID,
        type: "circle",
        source: SOURCE_ID,
        filter: buildFilterExpr(activeCategories),
        slot: "overlay-points",
        order: 5,
        paint: {
          "circle-radius": ["interpolate", ["linear"], ["zoom"], 2, 6, 5, 10, 10, 16, 14, 22],
          "circle-color": buildColorExpr(),
          "circle-opacity": 0.85,
          "circle-stroke-color": buildStrokeColorExpr(),
          "circle-stroke-width": buildStrokeWidthExpr(),
          "circle-stroke-opacity": 0.9,
        },
      },
    ],
  };
}

export function NaturalEventLayer() {
  const { mapRef, mapReady, styleVersion } = useMap();
  const env = useEnv();
  const locale = useLocale();
  const dates = useDateTimeFormat();
  const registry = useIntegrationRegistry();
  const t = useTranslations("naturalEvents");
  const layerVisible = useNaturalEventStore((s) => s.layerVisible);
  const resolveContributors = useContributorResolver();
  useRenderedMapAttributions("natural-events", [CIRCLE_LAYER_ID], layerVisible);
  const days = useNaturalEventStore((s) => s.days);
  const activeCategories = useNaturalEventStore((s) => s.activeCategories);
  const setLoading = useNaturalEventStore((s) => s.setLoading);
  const setEventCount = useNaturalEventStore((s) => s.setEventCount);
  const setLastUpdated = useNaturalEventStore((s) => s.setLastUpdated);
  const setUnavailable = useNaturalEventStore((s) => s.setUnavailable);
  const setPartial = useNaturalEventStore((s) => s.setPartial);

  useOverlayExclusion("natural-events", layerVisible);

  const popup = useMapOverlayPopup(layerVisible);
  const { publish: publishGeoJson, beginRequest } = useGeoJsonSourceDataBridge({
    mapRef,
    mapReady,
    styleVersion,
    visible: layerVisible,
  });

  const showEvents = useFeaturesUntilDeadline(
    layerVisible,
    useCallback(
      (data: GeoJSON.FeatureCollection) => {
        setEventCount(data.features.length);
        publishGeoJson([{ sourceId: SOURCE_ID, data }]);
      },
      [publishGeoJson, setEventCount],
    ),
    popup.close,
  );

  const fetchEvents = useCallback(async () => {
    const map = mapRef.current;
    if (!map) return;

    let url = `${env.apiUrl}/api/integrations/overlay-natural-events/events?status=open&lang=${encodeURIComponent(locale)}`;
    if (days != null) {
      url += `&days=${days}`;
    }

    const request = beginRequest();
    setLoading(true);
    try {
      const res = await fetch(url, { signal: request.signal });
      if (!request.isCurrent()) return;
      if (!res.ok) {
        setUnavailable(true);
        return;
      }
      const data = await res.json();
      if (!request.isCurrent()) return;
      setUnavailable(false);
      setPartial((data as { partial?: unknown }).partial === true);
      setLastUpdated(Date.now());

      const captured = captureHazardFeatures(data, resolveContributors, (feature) =>
        Array.isArray(feature.properties?.sources) ? feature.properties.sources : [],
      );
      showEvents(captured);
    } catch {
      // A network failure leaves the layer as it was; an aborted request says nothing.
      if (request.isCurrent()) setUnavailable(true);
    } finally {
      if (request.isLatest()) setLoading(false);
    }
  }, [
    resolveContributors,
    beginRequest,
    env.apiUrl,
    locale,
    mapRef,
    days,
    showEvents,
    setLoading,
    setLastUpdated,
    setUnavailable,
    setPartial,
  ]);

  useMapLayerGroup(
    useMemo(
      () => (layerVisible ? naturalEventsGroup(activeCategories) : null),
      [layerVisible, activeCategories],
    ),
  );

  // Showing the overlay or changing the time window or language fetches immediately.
  useEffect(() => {
    if (!mapReady) return;
    if (layerVisible) void fetchEvents();
    else setEventCount(0);
  }, [mapReady, layerVisible, fetchEvents, setEventCount]);

  // Auto-refresh
  useEffect(() => {
    if (!layerVisible) return;
    return repeatInForeground(() => void fetchEvents(), REFRESH_INTERVAL_MS);
  }, [layerVisible, fetchEvents]);

  // Click popup
  const creditOptions = usePopupCreditOptions();
  useMapOverlayInteraction({
    id: "overlay-natural-events",
    layerIds: [CIRCLE_LAYER_ID],
    priority: 50,
    enabled: layerVisible,
    onClick: ({ features }) => {
      const f = features[0];
      if (!f) return;
      const p = f.properties as Record<string, string | number | null>;
      const coords = (f.geometry as { coordinates: number[] }).coordinates as [number, number];

      const catId = String(p.categoryId || "");
      const catTitle = (ALL_CATEGORIES as readonly string[]).includes(catId)
        ? t(catId)
        : String(p.categoryTitle || catId);
      const title = p.title ? String(p.title) : catTitle;
      const catColor = CATEGORY_COLORS[catId] || "#78909c";
      const date = p.date ? dates.date(String(p.date)) : "";
      const sourceUrl = String(p.sourceUrl ?? "");
      const link = String(p.link ?? "");
      const magLabel = p.magnitudeLabel ? String(p.magnitudeLabel) : "";
      const alertLevel = p.alertLevel ? String(p.alertLevel) : null;
      const sourceId = String(p.source ?? "");
      const dataSource = registry.findDataSource(sourceId)?.name ?? sourceId;
      const html = buildPopup({
        title,
        subtitle: date,
        tags: [
          { text: catTitle, color: catColor },
          {
            text:
              alertLevel && alertLevel !== "green"
                ? t(alertLevel === "red" ? "alertRed" : "alertOrange")
                : "",
            tone: alertLevel === "red" ? "critical" : "moderate",
          },
        ],
        rows: [{ label: t("magnitude"), value: magLabel }],
        links: [
          { label: t("viewSource"), href: sourceUrl },
          { label: dataSource, href: link },
        ],
        notes: [!sanitizeUrl(link) && !sanitizeUrl(sourceUrl) ? dataSource : ""],
      });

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
