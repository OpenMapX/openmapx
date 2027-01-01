"use client";

import { useOverlayExclusion } from "@openmapx/core";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import * as maplibregl from "maplibre-gl";
import { useTranslations } from "next-intl";
import { useEffect, useMemo, useRef, useState } from "react";
import { addLayerInSlot } from "@/integration-api/map/layerStack";
import { useMap } from "@/integration-api/map/MapContext";
import {
  registerMapOverlayInteraction,
  removeMapOverlayPopup,
  replaceMapOverlayPopup,
} from "@/integration-api/map/mapInteractionArbiter";
import { buildPopupCard, type PopupCardSpec } from "@/integration-api/map/popupCard";
import { buildPopupCreditsHtml } from "@/integration-api/map/popupCredits";
import { flowColorExpression } from "@/integration-api/map/trafficFlowExpression";
import { useMapStyleEffect } from "@/integration-api/map/useMapStyleEffect";
import { useStyleSyncedLayer } from "@/integration-api/map/useStyleSyncedLayer";
import {
  flowFeatureContributorKey,
  flowFeatureContributors,
} from "@/integration-api/overlay/flowContributors";
import { useMapAttributions } from "@/integration-api/overlay/useMapAttributions";
import { useRenderedMapAttributions } from "@/integration-api/overlay/useRenderedMapAttributions";
import { createVectorTileCoverageContributorResolver } from "@/integration-api/overlay/vectorTileCoverageContributors";
import { useEnv } from "@/integration-api/runtime/EnvProvider";
import { usePopupCreditOptions } from "@/integration-api/runtime/usePopupCreditOptions";
import { useTrafficFlowStore } from "./store";
import { TRAFFIC_FLOW_OPACITY_EXPRESSION, TRAFFIC_FLOW_WITH_DATA_FILTER } from "./visual-style";

const SRC = "omx-traffic-flow-src";
const CASING = "omx-traffic-flow-casing";
const COLOR = "omx-traffic-flow-color";
/** Martin's function-source id; the tile layer inside carries the same name. */
const MARTIN_SOURCE = "segment_flow";
const SOURCE_LAYER = MARTIN_SOURCE;
const LAYER_MIN_ZOOM = 6;

/** Whether Martin's `/catalog` answer lists the flow source among its tile sources. */
function catalogServesFlow(catalog: unknown): boolean {
  if (typeof catalog !== "object" || catalog === null) return false;
  const tiles = (catalog as { tiles?: unknown }).tiles;
  return typeof tiles === "object" && tiles !== null && Object.hasOwn(tiles, MARTIN_SOURCE);
}

/**
 * Relative-speed (`speed_ratio` = current ÷ free-flow) → colour bands. A
 * segment with no measured ratio but a declared `los` is coloured by it:
 * queuing → red, stationary/blocked → dark red, heavy → orange, free_flow →
 * green. Segments with neither are filtered out of both layers, so a road
 * without data is never drawn as free-flowing.
 */
const COLOR_EXPR = flowColorExpression("speed_ratio", "los");

/**
 * Confidence → opacity: measured brightest, typical faintest. The floor (0.6 for
 * `typical` segments) is kept high enough that covered roads still read as
 * faint colour rather than letting the casing show through as black.
 */
const COLOR_WIDTH_EXPR: maplibregl.ExpressionSpecification = [
  "interpolate",
  ["exponential", 1.4],
  ["zoom"],
  6,
  ["match", ["get", "highway"], "motorway", 1.5, 0.6],
  16,
  ["match", ["get", "highway"], "motorway", 7, 3],
];

// Only slightly wider than COLOR_WIDTH_EXPR so the casing reads as a thin outline
// (a fraction of a pixel to ~1px per side), not a slab that dominates the colour.
const CASING_WIDTH_EXPR: maplibregl.ExpressionSpecification = [
  "interpolate",
  ["exponential", 1.4],
  ["zoom"],
  6,
  ["match", ["get", "highway"], "motorway", 2.2, 1],
  16,
  ["match", ["get", "highway"], "motorway", 8.5, 4],
];

/**
 * A CONSTANT positive offset for both directions. The `:b` (backward)
 * geometry is already `ST_Reverse`d into its own travel direction, so
 * "offset to the right of line direction" puts each carriageway on its own
 * side without matching on `dir`. A negative value for `dir === "b"` would
 * stack both directions on the SAME side instead.
 */
const OFFSET_EXPR: maplibregl.ExpressionSpecification = [
  "interpolate",
  ["exponential", 1.4],
  ["zoom"],
  6,
  0.5,
  16,
  3,
];

/**
 * Popup card layout for a clicked flow segment: reads the `segment_flow` MVT
 * tile's properties (segment_id, dir, highway, from_fraction, to_fraction,
 * speed_ratio, los, confidence, current_kph, free_flow_kph). A feature is the
 * measured stretch of a segment, so one segment_id can appear several times;
 * nothing here may treat it as a feature's identity. The tile carries NO `observed_at`/freshness
 * attribute (unlike the `/segments.geojson` and `/flow` fallback, whose
 * `RoadFlowSegment.observedAt` IS populated), so there is deliberately no
 * "N min ago" row here.
 */
const POPUP_SPEC: PopupCardSpec = {
  titleField: "roadRef",
  rows: [
    { field: "currentSpeedText", labelKey: "panel.currentSpeed", variant: "row" },
    { field: "freeFlowSpeedText", labelKey: "panel.freeFlowSpeed", variant: "row" },
    { field: "ratioText", labelKey: "panel.ratio", variant: "row" },
    { field: "losText", labelKey: "panel.los", variant: "row" },
    { field: "confidenceText", labelKey: "confidence.label", variant: "row" },
  ],
};

/** `123.4` → `"123 km/h"`; anything non-finite → "" so the row drops. */
function formatKph(raw: unknown): string {
  const n = raw == null || raw === "" ? Number.NaN : Number(raw);
  return Number.isFinite(n) ? `${Math.round(n)} km/h` : "";
}

/** OSM `highway` tag → a display-ready label ("motorway" → "Motorway"). */
function humanizeHighway(raw: string): string {
  const s = raw.replace(/_/g, " ");
  return s.length === 0 ? s : s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * Derive the popup's display fields from a clicked feature's raw tile
 * properties. `roadRef` prefers a `ref` (e.g. "A1") over the humanized
 * `highway` tag: `ref` isn't on the `segment_flow` tile today but is kept as
 * a graceful fallback should a future tile revision add it.
 */
function buildPopupProperties(
  p: Record<string, unknown>,
  t: (key: string) => string,
): Record<string, unknown> {
  const ref = typeof p.ref === "string" && p.ref ? p.ref : undefined;
  const highway = typeof p.highway === "string" && p.highway ? p.highway : undefined;
  const los = typeof p.los === "string" && p.los ? p.los : undefined;
  const confidence = typeof p.confidence === "string" && p.confidence ? p.confidence : undefined;
  const speedRatio =
    p.speed_ratio == null || p.speed_ratio === "" ? Number.NaN : Number(p.speed_ratio);
  return {
    roadRef: ref ?? (highway ? humanizeHighway(highway) : ""),
    currentSpeedText: formatKph(p.current_kph),
    freeFlowSpeedText: formatKph(p.free_flow_kph),
    ratioText: Number.isFinite(speedRatio) ? `${Math.round(speedRatio * 100)}%` : "",
    losText: los ? t(`los.${los}`) : "",
    confidenceText: confidence ? t(`confidence.${confidence}`) : "",
  };
}

export function TrafficFlowLayer() {
  const map = useMap();
  const { mapRef, mapReady, styleVersion } = map;
  const glMap = mapRef.current;
  const env = useEnv();
  const showFlow = useTrafficFlowStore((s) => s.panelOpen && s.layerVisible);
  const [popupContributors, setPopupContributors] = useState<Attribution[]>([]);
  useMapAttributions("traffic-flow-popup", showFlow ? popupContributors : []);
  const tileCredits = useMemo(
    () =>
      createVectorTileCoverageContributorResolver({
        sourceId: SRC,
        sourceLayer: SOURCE_LAYER,
        layerIds: [CASING, COLOR],
        // Color includes geometry plus the ratio/LOS and opacity projection inputs.
        // This key also proves equivalence for casing's geometry-only subset.
        featureContributorKey: (properties) => flowFeatureContributorKey(properties, "color"),
        resolveFeatureContributors: (properties, layerId) =>
          flowFeatureContributors(properties, layerId === CASING ? "casing" : "color"),
      }),
    [],
  );
  // Deliberately conservative at tile edges. Do not add these dense road layers
  // to the shared exact query: it materializes ~90k hits for a few suppliers.
  useRenderedMapAttributions("traffic-flow", [], showFlow, {
    resolveTileCoverageContributors: () => (glMap ? tileCredits(glMap) : []),
  });
  useOverlayExclusion("traffic-flow", showFlow);

  const martinBase = env.martinBaseUrl;

  const addSource = (m: maplibregl.Map) => {
    m.addSource(SRC, {
      type: "vector",
      // Bare function name: Martin's default function-source id (confirm via
      // /martin/catalog). No `.pbf` suffix: the PWA service worker
      // CacheFirst-caches /\.pbf$/ URLs for 30 days, which would freeze this
      // "live" layer.
      tiles: [`${martinBase}/${MARTIN_SOURCE}/{z}/{x}/{y}`],
      minzoom: 5,
      maxzoom: 16,
    });
  };

  useStyleSyncedLayer({
    map,
    visible: showFlow,
    sourceId: SRC,
    layerId: CASING,
    addSource,
    addLayer: (m) => {
      addLayerInSlot(
        m,
        {
          id: CASING,
          type: "line",
          source: SRC,
          "source-layer": SOURCE_LAYER,
          minzoom: LAYER_MIN_ZOOM,
          filter: TRAFFIC_FLOW_WITH_DATA_FILTER,
          layout: { "line-cap": "round", "line-join": "round" },
          paint: {
            // Light, semi-transparent slate: a subtle outline for contrast and
            // to separate parallel carriageways/ramps, without reading as black.
            "line-color": "#7a8496",
            "line-opacity": 0.5,
            "line-width": CASING_WIDTH_EXPR,
            "line-gap-width": 0,
          },
        },
        "traffic-flow",
        0,
      );
    },
    deps: [mapReady, styleVersion, mapRef, showFlow, martinBase],
  });

  useStyleSyncedLayer({
    map,
    visible: showFlow,
    sourceId: SRC,
    layerId: COLOR,
    addSource,
    addLayer: (m) => {
      addLayerInSlot(
        m,
        {
          id: COLOR,
          type: "line",
          source: SRC,
          "source-layer": SOURCE_LAYER,
          minzoom: LAYER_MIN_ZOOM,
          filter: TRAFFIC_FLOW_WITH_DATA_FILTER,
          layout: { "line-cap": "round", "line-join": "round" },
          paint: {
            "line-color": COLOR_EXPR,
            "line-opacity": TRAFFIC_FLOW_OPACITY_EXPRESSION,
            "line-width": COLOR_WIDTH_EXPR,
            "line-offset": OFFSET_EXPR,
          },
        },
        "traffic-flow",
        1,
      );
    },
    deps: [mapReady, styleVersion, mapRef, showFlow, martinBase],
  });

  // The tiles come from a flow-tile provider function behind Martin, so without
  // either the overlay would draw nothing while still being offered. MapLibre
  // reports failed tiles as `error` events but drops a 404 silently, and a
  // missing source is exactly a 404, so Martin's catalog is asked as well. Map
  // listeners outlive a style swap; the re-added source keeps the same id.
  const setUnavailable = useTrafficFlowStore((s) => s.setUnavailable);
  useEffect(() => {
    if (!glMap || !mapReady || !showFlow) return;
    setUnavailable(false);
    const controller = new AbortController();
    void fetch(`${martinBase}/catalog`, { cache: "no-store", signal: controller.signal })
      .then(async (res) => res.ok && catalogServesFlow(await res.json()))
      .catch(() => false)
      .then((served) => {
        if (!served && !controller.signal.aborted) setUnavailable(true);
      });
    const onError = (event: maplibregl.ErrorEvent & { sourceId?: string }) => {
      if (event.sourceId === SRC) setUnavailable(true);
    };
    const onSourceData = (event: maplibregl.MapSourceDataEvent) => {
      if (event.sourceId === SRC && event.tile) setUnavailable(false);
    };
    glMap.on("error", onError);
    glMap.on("sourcedata", onSourceData);
    return () => {
      controller.abort();
      glMap.off("error", onError);
      glMap.off("sourcedata", onSourceData);
    };
  }, [glMap, mapReady, showFlow, martinBase, setUnavailable]);

  // Keep the latest translator in a ref so the imperative click handler
  // (bound once per effect) always uses the current locale.
  const t = useTranslations("trafficFlow");
  const creditOptions = usePopupCreditOptions();
  const creditRef = useRef(creditOptions);
  const tRef = useRef(t);
  useEffect(() => {
    creditRef.current = creditOptions;
    tRef.current = t;
  }, [t, creditOptions]);
  const popupRef = useRef<maplibregl.Popup | null>(null);

  // Flow is intentionally lower priority than incidents when both overlays
  // have a rendered hit at the same point. The shared arbiter also owns the
  // pointer cursor and popup replacement for this map.
  useMapStyleEffect(
    map,
    (activeMap) => {
      const unregister = registerMapOverlayInteraction(activeMap, {
        id: "traffic-flow",
        layerIds: [COLOR],
        priority: 10,
        onClick: ({ event, features }) => {
          const feature = features[0];
          if (!feature) return;
          const properties = (feature.properties ?? {}) as Record<string, unknown>;
          const popup = new maplibregl.Popup({
            closeButton: true,
            maxWidth: "280px",
            className: "omx-popup",
          })
            .setLngLat(event.lngLat)
            .setHTML(
              buildPopupCard(POPUP_SPEC, buildPopupProperties(properties, tRef.current), (k) =>
                tRef.current(k),
              ) +
                buildPopupCreditsHtml(
                  flowFeatureContributors(properties, "popup"),
                  creditRef.current,
                ),
            );
          popupRef.current = popup;
          setPopupContributors(flowFeatureContributors(properties, "popup"));
          popup.on("close", () => {
            if (popupRef.current === popup) {
              popupRef.current = null;
              setPopupContributors([]);
            }
          });
          replaceMapOverlayPopup(activeMap, popup);
        },
      });
      return () => {
        unregister();
        if (popupRef.current) {
          removeMapOverlayPopup(activeMap, popupRef.current);
          popupRef.current = null;
        }
        setPopupContributors([]);
      };
    },
    { enabled: showFlow },
  );

  return null;
}
