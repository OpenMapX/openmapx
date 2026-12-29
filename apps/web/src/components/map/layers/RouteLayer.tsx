"use client";

import { useTheme } from "@mui/material/styles";
import type { LngLat } from "@openmapx/core";
import { useDataSources, useDirectionsStore } from "@openmapx/core";
import { useIntegrationRegistry } from "@openmapx/integration-framework/react";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import {
  contributorsForRecordFields,
  contributorsForRecords,
  readCapturedContributors,
  readCapturedFieldContributors,
  serializeContributors,
  snapshotContributors,
  withFeatureContributors,
} from "@openmapx/mobility-core/contributors";
import { captureGeometryContributors } from "@openmapx/mobility-core/geometry-contributors";
import type * as maplibregl from "maplibre-gl";
import type { MapMouseEvent } from "maplibre-gl";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useMemo, useRef } from "react";
import { INTERACTIVE_LAYER_IDS } from "@/integration-api/map/interactiveLayers";
import { useMap } from "@/integration-api/map/MapContext";
import { getMapClickOwner } from "@/integration-api/map/mapClickOwnership";
import {
  EMPTY_FEATURE_COLLECTION,
  type MapLayerGroup,
  type SlottedLayer,
} from "@/integration-api/map/mapLayerGroup";
import { bindMapMarkerActivation } from "@/integration-api/map/mapMarkerActivation";
import { useDrawnDirectionsRoutes } from "@/integration-api/map/useDrawnDirectionsRoutes";
import { useMapLayerGroup } from "@/integration-api/map/useMapLayerGroup";
import { useMapStyleEffect } from "@/integration-api/map/useMapStyleEffect";
import { markerMapContributors } from "@/integration-api/overlay/markerMapContribution";
import { useRenderedMapAttributions } from "@/integration-api/overlay/useRenderedMapAttributions";
import { clientLog } from "@/lib/clientLog";
import { routeTarget } from "@/lib/directions/routeTarget";
import { getMapObstructionInsets, subscribeMapObstructions } from "@/lib/mapObstructions";
import { EV_CHARGING_SOURCE_ID, openChargerPlace } from "@/lib/openChargerPlace";
import { positionBounds } from "@/lib/positionBounds";
import { routeAttributions } from "@/lib/routeAttributions";
import { type RouteGap, routeGaps } from "@/lib/routeGaps";
import { lineInView, lineOnMap, pointNear, routeOnMap } from "@/lib/routeOnMap";
import { ROUTE_ALT_OPACITY, ROUTE_COLORS, ROUTE_WIDTHS } from "@/lib/routeStyle";
import { createAnimationFrameCoalescer } from "@/lib/timers";
import { DESTINATION_PIN, STOP_SIZE } from "../waypointGeometry";
import { routeGeometryFeatures } from "./routeGeometryFeatures";
import { routePillAnchors } from "./routePillAnchors";

const SOURCE_ID = "route-source";
const GAPS_SOURCE_ID = "route-gaps-source";
const LAYER_GAPS = "route-gaps";
const LAYER_ALT_CASING = "route-alt-casing";
const LAYER_ALT_LINE = "route-alt-line";
const LAYER_ACTIVE_CASING = "route-active-casing";
const LAYER_ACTIVE_LINE = "route-active-line";

// EV charge-stop pins reuse the same circle-marker style DataSourceLayer uses
// for EV charging (green/amber availability, neutral default). Do not invent
// a new marker.
// Neutral grey rather than the brand colour: the brand is itself green, so an
// unknown-availability pin would otherwise read as "available".
const UNKNOWN_AVAILABILITY_COLOR = "#5F6368";
const EV_STOPS_SOURCE_ID = "ev-stops-source";
const EV_STOPS_LAYER_ID = "ev-stops-layer";

const MAX_DURATION_FORMAT_CACHE = 64;
const durationFormatCache = new Map<string, Intl.NumberFormat>();
let cachedNumberFormatCtor: typeof Intl.NumberFormat = Intl.NumberFormat;

function getDurationUnitFormat(
  locale: string,
  unit: "second" | "minute" | "hour",
): Intl.NumberFormat {
  const NumberFormatCtor = Intl.NumberFormat;
  if (cachedNumberFormatCtor !== NumberFormatCtor) {
    durationFormatCache.clear();
    cachedNumberFormatCtor = NumberFormatCtor;
  }
  const key = `${locale}|${unit}`;
  const existing = durationFormatCache.get(key);
  if (existing) return existing;
  const formatter = new NumberFormatCtor(locale, {
    style: "unit",
    unit,
    unitDisplay: "short",
  });
  if (durationFormatCache.size >= MAX_DURATION_FORMAT_CACHE) {
    const oldest = durationFormatCache.keys().next().value;
    if (oldest !== undefined) durationFormatCache.delete(oldest);
  }
  durationFormatCache.set(key, formatter);
  return formatter;
}

export function localizedDuration(seconds: number, locale: string): string {
  if (seconds < 60) {
    return getDurationUnitFormat(locale, "second").format(Math.round(seconds));
  }
  const minutes = Math.round(seconds / 60);
  const minuteFormat = getDurationUnitFormat(locale, "minute");
  if (minutes < 60) return minuteFormat.format(minutes);
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  const hourText = getDurationUnitFormat(locale, "hour").format(hours);
  return remainder === 0 ? hourText : `${hourText} ${minuteFormat.format(remainder)}`;
}

export function RouteLayer() {
  const mapContext = useMap();
  const { mapRef, fitBounds } = mapContext;
  const locale = useLocale();
  const t = useTranslations("directions");
  const theme = useTheme();
  const waypoints = useDirectionsStore((s) => s.waypoints);
  const setActiveRouteIndex = useDirectionsStore((s) => s.setActiveRouteIndex);
  const {
    routes: drawn,
    activeRouteIndex,
    provider,
    mode,
    isEvMode,
    evStops,
    navigating,
  } = useDrawnDirectionsRoutes();
  const routes = useMemo(() => drawn.map(routeOnMap), [drawn]);
  // Charge-stop pins open the place card with the same category the data-source
  // layer applies, so the card looks identical however the charger was reached.
  const { data: dataSourcesData } = useDataSources();
  const evSourceMeta = useMemo(
    () => dataSourcesData?.sources?.find((s) => s.id === EV_CHARGING_SOURCE_ID) ?? null,
    [dataSourcesData],
  );

  const registry = useIntegrationRegistry();
  const pillReceipts = useRef(new Map<HTMLElement, readonly Attribution[]>());
  useRenderedMapAttributions(
    "route",
    [LAYER_GAPS, LAYER_ALT_CASING, LAYER_ALT_LINE, LAYER_ACTIVE_CASING, LAYER_ACTIVE_LINE],
    !navigating,
    {
      resolveCustomContributors: () => {
        const container = mapRef.current?.getContainer();
        return container
          ? contributorsForRecords(
              [...pillReceipts.current].map(([element, contributors]) => ({
                contributors: markerMapContributors(container, element, contributors),
              })),
            )
          : [];
      },
    },
  );

  const hasWaypoints = waypoints.some((waypoint) => waypoint.coords !== null);
  const routeFeatures = useMemo(() => {
    if (
      !hasWaypoints ||
      navigating ||
      mode === "transit" ||
      mode === "flying" ||
      routes.length === 0
    ) {
      return EMPTY_FEATURE_COLLECTION;
    }
    const features = routes.flatMap((route, i) =>
      routeGeometryFeatures(route, {
        type: i === activeRouteIndex ? "active" : "alt",
        routeIndex: i,
      }),
    );
    // The active route draws last so it sits over its alternates within the layer.
    features.sort((a) => (a.properties.type === "active" ? 1 : -1));
    return { type: "FeatureCollection" as const, features };
  }, [routes, activeRouteIndex, mode, navigating, hasWaypoints]);

  // The way between a place and a route that begins or ends away from it. Only
  // the road planner explains it, so a ride leaves it out.
  const origin = routeTarget(waypoints[0]);
  const destination = routeTarget(waypoints.at(-1));
  const gapFeatures = useMemo(() => {
    const shown = routeFeatures.features.length > 0 && mode !== "ride";
    const route = shown ? routes[activeRouteIndex] : undefined;
    const { start, end } = routeGaps(
      route?.geometry,
      origin && pointNear(origin, route?.geometry[0]),
      destination && pointNear(destination, route?.geometry.at(-1)),
    );
    const spans = route ? captureGeometryContributors(route) : [];
    const feature = (gap: RouteGap | null, contributors: readonly Attribution[] = []) =>
      gap
        ? [
            withFeatureContributors(
              {
                type: "Feature" as const,
                properties: {},
                geometry: { type: "LineString" as const, coordinates: gap.line },
              },
              contributors,
            ),
          ]
        : [];
    return {
      type: "FeatureCollection" as const,
      features: [
        ...feature(start, spans[0]?.contributors),
        ...feature(end, spans.at(-1)?.contributors),
      ],
    };
  }, [routeFeatures, routes, activeRouteIndex, mode, origin, destination]);

  // A walk is drawn as dots, the way maps mark a footpath, without the
  // casing that would join them back into a line.
  const walking = mode === "walking";
  const routeGroup = useMemo<MapLayerGroup>(() => {
    const dotted = walking ? { "line-dasharray": [0, 2] } : {};
    const casingOpacity = walking ? 0 : undefined;
    return {
      sources: {
        [SOURCE_ID]: { type: "geojson", data: routeFeatures },
        [GAPS_SOURCE_ID]: { type: "geojson", data: gapFeatures },
      },
      layers: [
        {
          id: LAYER_GAPS,
          type: "line",
          source: GAPS_SOURCE_ID,
          layout: { "line-join": "round", "line-cap": "round" },
          paint: {
            "line-color": ROUTE_COLORS.navAlt,
            "line-width": ROUTE_WIDTHS.planning.altLine,
            "line-dasharray": [0, 2],
          },
          slot: "route-alt",
          order: -1,
        },
        {
          id: LAYER_ALT_CASING,
          type: "line",
          source: SOURCE_ID,
          filter: ["==", ["get", "type"], "alt"],
          layout: { "line-join": "round", "line-cap": "round" },
          paint: {
            "line-color": ROUTE_COLORS.altCasing,
            "line-width": ROUTE_WIDTHS.planning.altCasing,
            "line-opacity": casingOpacity ?? ROUTE_ALT_OPACITY,
          },
          slot: "route-alt",
          order: 0,
        },
        {
          id: LAYER_ALT_LINE,
          type: "line",
          source: SOURCE_ID,
          filter: ["==", ["get", "type"], "alt"],
          layout: { "line-join": "round", "line-cap": "round" },
          paint: {
            "line-color": ROUTE_COLORS.alt,
            "line-width": ROUTE_WIDTHS.planning.altLine,
            "line-opacity": ROUTE_ALT_OPACITY,
            ...dotted,
          },
          slot: "route-alt",
          order: 1,
        },
        {
          id: LAYER_ACTIVE_CASING,
          type: "line",
          source: SOURCE_ID,
          filter: ["==", ["get", "type"], "active"],
          layout: { "line-join": "round", "line-cap": "round" },
          paint: {
            "line-color": ROUTE_COLORS.casing,
            "line-width": ROUTE_WIDTHS.planning.casing,
            "line-opacity": casingOpacity ?? 1,
          },
          slot: "route-active",
          order: 0,
        },
        {
          id: LAYER_ACTIVE_LINE,
          type: "line",
          source: SOURCE_ID,
          filter: ["==", ["get", "type"], "active"],
          layout: { "line-join": "round", "line-cap": "round" },
          paint: {
            "line-color": ROUTE_COLORS.active,
            "line-width": ROUTE_WIDTHS.planning.line,
            ...dotted,
          },
          slot: "route-active",
          order: 1,
        },
      ] satisfies SlottedLayer[],
    };
  }, [routeFeatures, gapFeatures, walking]);
  useMapLayerGroup(routeGroup);

  // DOM pills are keyboard-focusable and remain on the map while a style swap
  // reconstructs the line group. Their anchors are refreshed after camera moves
  // and whenever panels or the mobile sheet change the usable viewport.
  useMapStyleEffect(
    mapContext,
    (map) => {
      const activeDuration = routes[activeRouteIndex]?.duration;
      const visible = hasWaypoints && !navigating && mode !== "transit" && mode !== "flying";
      if (
        !visible ||
        activeDuration === undefined ||
        !Number.isFinite(activeDuration) ||
        activeDuration < 0
      )
        return;

      const pillData = routes.flatMap((route, index) => {
        if (!Number.isFinite(route.duration) || route.duration < 0) return [];
        const selected = index === activeRouteIndex;
        const delta = route.duration - activeDuration;
        const difference =
          Math.round(Math.abs(delta)) === 0
            ? t("mapRouteSameTime")
            : `${delta > 0 ? "+" : "−"}${localizedDuration(Math.abs(delta), locale)}`;
        const label = selected ? localizedDuration(route.duration, locale) : difference;
        return [
          {
            index,
            route,
            selected,
            label,
            accessible: selected
              ? t("mapRouteSelected", { duration: label })
              : t("mapRouteSelect", { difference }),
          },
        ];
      });
      if (pillData.length === 0) return;

      let cancelled = false;
      const markers = new Map<number, maplibregl.Marker>();
      const elements = new Map<number, HTMLElement>();
      const refresh = (Marker: typeof maplibregl.Marker) => {
        if (cancelled) return;
        const container = map.getContainer();
        const center = map.getCenter().lng;
        const anchors = routePillAnchors(
          pillData.map(({ index, route, label }) => ({
            routeIndex: index,
            geometry: lineInView(route.geometry, center),
            width: Math.max(64, label.length * 9 + 28),
          })),
          activeRouteIndex,
          (coordinate) => map.project(coordinate),
          {
            width: container.clientWidth,
            height: container.clientHeight,
            insets: getMapObstructionInsets(),
            waypoints: waypoints.map(({ coords }) => coords && pointNear(coords, [center, 0])),
          },
        );
        const shown = new Set(anchors.map((anchor) => anchor.routeIndex));
        for (const [index, marker] of markers) {
          if (shown.has(index)) continue;
          const element = elements.get(index);
          if (element) pillReceipts.current.delete(element);
          elements.delete(index);
          marker.remove();
          markers.delete(index);
        }
        for (const { routeIndex, coordinate } of anchors) {
          const existing = markers.get(routeIndex);
          if (existing) {
            existing.setLngLat(coordinate);
            continue;
          }
          const pill = pillData.find((entry) => entry.index === routeIndex);
          if (!pill) continue;
          const element = document.createElement(pill.selected ? "span" : "button");
          element.className = "omx-route-map-pill";
          element.textContent = pill.label;
          element.setAttribute("aria-label", pill.accessible);
          element.style.backgroundColor = pill.selected
            ? theme.palette.primary.main
            : theme.palette.background.paper;
          element.style.color = pill.selected
            ? theme.palette.primary.contrastText
            : theme.palette.text.primary;
          element.style.borderColor = pill.selected
            ? theme.palette.primary.main
            : theme.palette.divider;
          if (element instanceof HTMLButtonElement) {
            element.type = "button";
            bindMapMarkerActivation(element, { onActivate: () => setActiveRouteIndex(routeIndex) });
          } else {
            // The selected route's pill has nothing to do, but a tap on it is
            // still not a tap on the map below.
            bindMapMarkerActivation(element);
          }
          elements.set(routeIndex, element);
          pillReceipts.current.set(
            element,
            routeAttributions(registry, provider, pill.route, ["duration"]),
          );
          markers.set(
            routeIndex,
            new Marker({ element, anchor: "center" }).setLngLat(coordinate).addTo(map),
          );
        }
      };
      let markerClass: typeof maplibregl.Marker | null = null;
      let loading = false;
      const update = () => {
        if (cancelled) return;
        if (markerClass) {
          refresh(markerClass);
          return;
        }
        if (loading) return;
        loading = true;
        void import("maplibre-gl")
          .then(({ Marker }) => {
            if (cancelled) return;
            refresh(Marker);
            markerClass = Marker;
          })
          .catch((error: unknown) => {
            if (!cancelled)
              clientLog.error("[map] route pills could not load; retrying on map movement", error);
          })
          .finally(() => {
            loading = false;
          });
      };
      map.on("moveend", update);
      map.on("resize", update);
      const unsubscribeObstructions = subscribeMapObstructions(update);
      update();
      return () => {
        cancelled = true;
        map.off("moveend", update);
        map.off("resize", update);
        unsubscribeObstructions();
        for (const marker of markers.values()) marker.remove();
        markers.clear();
        pillReceipts.current.clear();
      };
    },
    {
      deps: [
        routes,
        activeRouteIndex,
        mode,
        navigating,
        hasWaypoints,
        waypoints,
        locale,
        t,
        theme,
        setActiveRouteIndex,
        registry,
        provider,
      ],
    },
  );

  // Delegated listeners live on the map, not the style, and survive a style
  // swap. They still need the map itself: it is created after this component
  // mounts, so bind once it is ready, and again if the map instance is
  // replaced (announced by styleVersion while mapRef keeps its identity).
  useMapStyleEffect(
    mapContext,
    (map) => {
      const onClick = (e: maplibregl.MapLayerMouseEvent) => {
        if (getMapClickOwner(e)) return;
        // A pin or label drawn over an alternative (an along-route result, a
        // category marker) owns its tap; selecting the route beneath would replan
        // away from what the user tapped. Area fills lie under the route and keep
        // it selectable.
        const interactive = [...INTERACTIVE_LAYER_IDS].filter((id) => {
          const type = map.getLayer(id)?.type;
          return type === "symbol" || type === "circle";
        });
        if (
          interactive.length > 0 &&
          map.queryRenderedFeatures(e.point, { layers: interactive }).length > 0
        ) {
          return;
        }
        const idx = e.features?.[0]?.properties?.routeIndex as number | undefined;
        if (idx !== undefined) setActiveRouteIndex(idx);
      };
      // Take back only a pointer this handler set; overlays show their own.
      let ownsCursor = false;
      const clearCursor = () => {
        if (!ownsCursor) return;
        map.getCanvasContainer().style.cursor = "";
        ownsCursor = false;
      };
      const processMouseMove = (e: maplibregl.MapMouseEvent) => {
        if (!map.getLayer(LAYER_ALT_LINE)) {
          clearCursor();
          return;
        }
        const over = map.queryRenderedFeatures(e.point, { layers: [LAYER_ALT_LINE] }).length > 0;
        if (over || ownsCursor) map.getCanvasContainer().style.cursor = over ? "pointer" : "";
        ownsCursor = over;
      };
      const moveCoalescer = createAnimationFrameCoalescer(processMouseMove);
      const onMouseMove = (e: maplibregl.MapMouseEvent) => {
        if (e.originalEvent?.buttons) {
          moveCoalescer.cancel();
          clearCursor();
          return;
        }
        moveCoalescer.schedule(e);
      };
      const onMouseOut = () => {
        moveCoalescer.cancel();
        clearCursor();
      };
      map.on("click", LAYER_ALT_LINE, onClick);
      map.on("mousemove", onMouseMove);
      map.on("mouseout", onMouseOut);
      return () => {
        moveCoalescer.cancel();
        map.off("click", LAYER_ALT_LINE, onClick);
        map.off("mousemove", onMouseMove);
        map.off("mouseout", onMouseOut);
        clearCursor();
      };
    },
    { deps: [setActiveRouteIndex] },
  );

  // A tap on an alternative or a charge-stop pin belongs to it: the plain-map
  // click handler and base-map POI taps skip interactive layers.
  useEffect(() => {
    INTERACTIVE_LAYER_IDS.add(LAYER_ALT_LINE);
    INTERACTIVE_LAYER_IDS.add(EV_STOPS_LAYER_ID);
    return () => {
      INTERACTIVE_LAYER_IDS.delete(LAYER_ALT_LINE);
      INTERACTIVE_LAYER_IDS.delete(EV_STOPS_LAYER_ID);
    };
  }, []);

  // Fit the camera to a newly drawn route. This is camera behaviour, so a style
  // change must not re-fit and yank the map away from the user's position.
  useEffect(() => {
    if (navigating || mode === "transit" || mode === "flying" || routes.length === 0) return;

    const activeGeom = routes[activeRouteIndex]?.geometry;
    if (!activeGeom || activeGeom.length < 2) return;

    // EV charge-stop coordinates are inserted waypoints, so they should
    // already lie on `activeGeom`: widen the box anyway in case a stop sits
    // just off the drawn line (rounding/matching slack).
    const stopCoords = isEvMode
      ? lineOnMap(
          evStops.map((stop) => stop.station.coordinates),
          activeGeom[0],
        )
      : [];
    const gapCoords = gapFeatures.features.flatMap(({ geometry }) => geometry.coordinates);
    const bounds = positionBounds([...activeGeom, ...stopCoords, ...gapCoords]);
    if (!bounds) return;
    fitBounds(
      [
        [bounds.west, bounds.south],
        [bounds.east, bounds.north],
      ],
      80,
      { markerClearance: { top: DESTINATION_PIN.height + 6, bottom: STOP_SIZE / 2 + 6 } },
    );
  }, [routes, activeRouteIndex, mode, isEvMode, evStops, gapFeatures, fitBounds, navigating]);

  const evStopsData = useMemo(
    () => ({
      type: "FeatureCollection" as const,
      features: evStops.map((stop) =>
        withFeatureContributors(
          {
            type: "Feature" as const,
            geometry: { type: "Point" as const, coordinates: stop.station.coordinates },
            properties: {
              id: stop.station.id,
              name: stop.station.name,
              _stationContributors: serializeContributors(
                stop.station.contributors ??
                  stop.contributors ??
                  snapshotContributors(stop.attributions),
              ),
              _stationFieldContributors: JSON.stringify(
                stop.station.fieldContributors ??
                  (stop.fieldContributors !== undefined
                    ? {
                        id: contributorsForRecordFields(stop, ["station.id"]),
                        name: contributorsForRecordFields(stop, ["station.name"]),
                        coordinates: contributorsForRecordFields(stop, ["station.coordinates"]),
                      }
                    : undefined),
              ),
              availState: !stop.availability
                ? "unknown"
                : stop.availability.available > 0
                  ? "available"
                  : "busy",
            },
          },
          stop.fieldContributors !== undefined
            ? contributorsForRecordFields(stop, [
                "station.coordinates",
                ...(stop.availability ? ["availability"] : []),
              ])
            : (stop.contributors ?? snapshotContributors(stop.attributions)),
        ),
      ),
    }),
    [evStops],
  );

  const evGroup = useMemo<MapLayerGroup | null>(() => {
    if (!isEvMode || evStops.length === 0) return null;
    return {
      sources: { [EV_STOPS_SOURCE_ID]: { type: "geojson", data: evStopsData } },
      layers: [
        {
          id: EV_STOPS_LAYER_ID,
          type: "circle",
          source: EV_STOPS_SOURCE_ID,
          paint: {
            "circle-radius": 7,
            "circle-color": [
              "match",
              ["get", "availState"],
              "available",
              "#2E7D32",
              "busy",
              "#F9A825",
              UNKNOWN_AVAILABILITY_COLOR,
            ],
            "circle-stroke-color": "#ffffff",
            "circle-stroke-width": 1.5,
          },
          slot: "route-markers",
          order: 0,
        },
      ] satisfies SlottedLayer[],
    };
  }, [evStops.length, evStopsData, isEvMode]);
  useMapLayerGroup(evGroup);
  useRenderedMapAttributions("route-ev-stops", [EV_STOPS_LAYER_ID], isEvMode && !navigating);

  // Charge-stop pins open the same floating place card as a charger clicked in
  // the data-source layer.
  // Bound once the map is ready; see the alternative-route effect above.
  useMapStyleEffect(
    mapContext,
    (map) => {
      const onStopClick = (e: MapMouseEvent) => {
        if (getMapClickOwner(e)) return;
        if (!map.getLayer(EV_STOPS_LAYER_ID)) return;
        const [feature] = map.queryRenderedFeatures(e.point, { layers: [EV_STOPS_LAYER_ID] });
        if (!feature) return;
        const props = feature.properties as {
          id: string;
          name: string;
          _stationContributors?: string;
          _stationFieldContributors?: string;
        };
        const coordinates = (feature.geometry as { coordinates: number[] }).coordinates as LngLat;
        openChargerPlace(
          {
            id: props.id,
            name: props.name,
            coordinates,
            contributors: readCapturedContributors(props._stationContributors) ?? [],
            fieldContributors:
              props._stationFieldContributors === undefined
                ? undefined
                : (readCapturedFieldContributors(props._stationFieldContributors) ?? {}),
          },
          {
            placeCategory: evSourceMeta?.placeCategory,
            placeCategoryRaw: evSourceMeta?.placeCategoryRaw,
          },
        );
      };
      const onStopEnter = () => {
        map.getCanvasContainer().style.cursor = "pointer";
      };
      const onStopLeave = () => {
        map.getCanvasContainer().style.cursor = "";
      };
      map.on("click", EV_STOPS_LAYER_ID, onStopClick);
      map.on("mouseenter", EV_STOPS_LAYER_ID, onStopEnter);
      map.on("mouseleave", EV_STOPS_LAYER_ID, onStopLeave);
      return () => {
        map.off("click", EV_STOPS_LAYER_ID, onStopClick);
        map.off("mouseenter", EV_STOPS_LAYER_ID, onStopEnter);
        map.off("mouseleave", EV_STOPS_LAYER_ID, onStopLeave);
      };
    },
    { deps: [evSourceMeta] },
  );

  return null;
}
