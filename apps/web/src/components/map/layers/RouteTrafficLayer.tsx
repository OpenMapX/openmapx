"use client";

import {
  isLiveNavigationStatus,
  type RouteFlowInput,
  useNavigationStore,
  useRouteFlow,
} from "@openmapx/core";
import { useIntegrationRegistry } from "@openmapx/integration-framework/react";
import { useMemo } from "react";
import {
  EMPTY_FEATURE_COLLECTION,
  type MapLayerGroup,
  type SlottedLayer,
} from "@/integration-api/map/mapLayerGroup";
import { flowColorExpression } from "@/integration-api/map/trafficFlowExpression";
import {
  type DrawnDirectionsRoutes,
  useDrawnDirectionsRoutes,
} from "@/integration-api/map/useDrawnDirectionsRoutes";
import { useMapLayerGroup } from "@/integration-api/map/useMapLayerGroup";
import { useRenderedMapAttributions } from "@/integration-api/overlay/useRenderedMapAttributions";
import { useNavRouteWidthLatitude } from "@/lib/navigation/useNavRouteWidthLatitude";
import { routeOnMap } from "@/lib/routeOnMap";
import { navRouteWidths, ROUTE_ALT_OPACITY, ROUTE_WIDTHS } from "@/lib/routeStyle";
import {
  activeSpanFilter,
  type BandRoute,
  buildCurrentSpanFeatures,
  buildStaticSpanFeatures,
} from "./routeFlowBands";
import type { DynamicLineState } from "./useMapDynamicLineState";
import { useMapDynamicLineState } from "./useMapDynamicLineState";

const SOURCE = "route-traffic-source";
const CURRENT_SOURCE = "route-traffic-current-source";
const ACTIVE_LAYER = "route-traffic-active";
const CURRENT_LAYER = "route-traffic-current";
const ALT_LAYER = "route-traffic-alt";

/** Congestion is a driving concern; a bike route through a jam is not slowed by it. */
const MOTORISED = new Set(["driving", "motorcycle"]);

/**
 * Live congestion painted on the route itself: the band is a slice of the drawn
 * line at the line's own width, so the casing still frames it and a coloured
 * stretch reads as part of the route rather than a road crossing it. Only
 * worse-than-free-flow stretches are painted — plain blue means clear ahead.
 *
 * Drawn whenever a motorised route is on the map, independent of the
 * traffic-flow overlay toggle: that toggle governs other roads, and turning it
 * off must not hide a jam on the road the user is about to drive.
 */
const NO_PLANNING: DrawnDirectionsRoutes = {
  routes: [],
  activeRouteIndex: 0,
  mode: "driving",
  isEvMode: false,
  evStops: [],
  navigating: true,
};
export function RouteTrafficLayer({ navigationOnly = false }: { navigationOnly?: boolean }) {
  const registry = useIntegrationRegistry();
  // The built-in route handler aggregates other integrations. Metadata does
  // not distinguish events-only providers from flow providers, so allow any
  // candidate and keep the fallback when metadata could not be loaded.
  if (registry.getAll().length > 0) {
    const domain = registry.getByDomain("road-conditions");
    if (
      !domain.some((i) => i.id === "road-conditions") ||
      !domain.some((i) => i.id !== "road-conditions" || !i.isBuiltIn)
    )
      return null;
  }
  return navigationOnly ? <RouteTrafficContent drawn={NO_PLANNING} /> : <PlanningTraffic />;
}
function PlanningTraffic() {
  const drawn = useDrawnDirectionsRoutes();
  return <RouteTrafficContent drawn={drawn} />;
}
function RouteTrafficContent({ drawn }: { drawn: DrawnDirectionsRoutes }) {
  const navStatus = useNavigationStore((s) => s.status);
  const navRoutes = useNavigationStore((s) => s.routes);
  const navMode = useNavigationStore((s) => s.mode);
  const alongMeters = useNavigationStore((s) => s.progress?.alongMeters ?? 0);

  const navigating = navStatus !== "idle";
  const widthLatitude = useNavRouteWidthLatitude();
  const navWidths = useMemo(() => navRouteWidths(widthLatitude), [widthLatitude]);
  const mode = navigating ? navMode : drawn.mode;
  const enabled = MOTORISED.has(mode);

  // Only ever set while actually navigating: in planning mode no progress
  // applies at all, and the active route is drawn exactly like an alternate
  // (fully in the static source, nothing "current").
  const currentAlongMeters = navigating ? alongMeters : 0;

  // While navigating the nav store owns the drawn route (traveled/remaining
  // split, live reroutes); otherwise the planning result does. Same bands, same
  // paint, different source of geometry.
  //
  // Deliberately excludes `alongMeters`/`currentAlongMeters`: this is what the
  // polled flow query keys off (via `flowInputs` below), and what the *static*
  // congestion source is built from. Letting progress into this dependency
  // list would re-hash every route's geometry, and re-publish the whole
  // congestion picture, on every GPS fix.
  const rawRoutes = useMemo<BandRoute[]>(() => {
    if (!enabled) return [];
    const source = navigating
      ? navRoutes.map((route, i) => ({ geometry: route.geometry, active: i === 0 }))
      : drawn.routes.map((route, i) => ({
          geometry: route.geometry,
          active: i === drawn.activeRouteIndex,
        }));
    return source
      .filter((entry) => entry.geometry.length >= 2)
      .map((entry, i) => ({
        id: `r${i}`,
        geometry: entry.geometry,
        variant: entry.active ? ("active" as const) : ("alt" as const),
      }));
  }, [enabled, navigating, navRoutes, drawn.routes, drawn.activeRouteIndex]);

  const routes = useMemo(() => rawRoutes.map(routeOnMap), [rawRoutes]);
  const flowInputs = useMemo<RouteFlowInput[]>(
    () => rawRoutes.map((route) => ({ id: route.id, geometry: route.geometry })),
    [rawRoutes],
  );
  // Congestion keeps polling in planning mode (there is no nav status to gate
  // on) and throughout an active drive, but stops once the driver arrives —
  // the disabled query keeps its last-fetched spans, so the bands stay drawn
  // exactly as `enabled` alone would draw them; only the refetching stops.
  const live = !navigating || isLiveNavigationStatus(navStatus);
  const spansByRoute = useRouteFlow(flowInputs, enabled && live);

  useRenderedMapAttributions("route-flow", [ACTIVE_LAYER, CURRENT_LAYER, ALT_LAYER], enabled);

  // The whole picture, untrimmed — never re-published on progress alone (see
  // `routes`'s own comment above).
  const staticFeatures = useMemo(
    () => (enabled ? buildStaticSpanFeatures(routes, spansByRoute) : EMPTY_FEATURE_COLLECTION),
    [enabled, routes, spansByRoute],
  );

  const activeRoute = useMemo(() => routes.find((route) => route.variant === "active"), [routes]);

  // The handful of features (usually 0 or 1) the driver is inside right now.
  // This *is* meant to change every GPS fix — cheap because it is small, not
  // because it is memoized away.
  const currentFeatures = useMemo(() => {
    if (!enabled || !activeRoute || currentAlongMeters <= 0) return EMPTY_FEATURE_COLLECTION;
    const spans = spansByRoute[activeRoute.id] ?? [];
    return {
      type: "FeatureCollection" as const,
      features: buildCurrentSpanFeatures(activeRoute, spans, currentAlongMeters),
    };
  }, [enabled, activeRoute, spansByRoute, currentAlongMeters]);

  const activeFilter = useMemo(() => activeSpanFilter(currentAlongMeters), [currentAlongMeters]);
  const dynamicState = useMemo<DynamicLineState>(
    () => ({ filters: { [ACTIVE_LAYER]: activeFilter } }),
    [activeFilter],
  );

  const group = useMemo<MapLayerGroup>(() => {
    const color = flowColorExpression("speedRatio", "los");
    // `route-traffic-active` and `route-traffic-current` share paint by
    // value, not by object reference: each layer gets its own literal so
    // nothing can mutate one and silently affect the other.
    // While navigating, the bands follow the route's own lane-wide ribbon.
    const activeLineWidth = navigating ? navWidths.line : ROUTE_WIDTHS.planning.line;
    return {
      sources: {
        [SOURCE]: { type: "geojson", data: staticFeatures },
        [CURRENT_SOURCE]: { type: "geojson", data: currentFeatures },
      },
      layers: [
        {
          id: ALT_LAYER,
          type: "line",
          source: SOURCE,
          filter: ["==", ["get", "variant"], "alt"],
          // Square ends: a rounded cap would bleed the jam's colour past where
          // the jam actually is.
          layout: { "line-join": "round", "line-cap": "butt" },
          paint: {
            "line-color": color,
            "line-opacity": ROUTE_ALT_OPACITY,
            "line-width": navigating ? ROUTE_WIDTHS.nav.altLine : ROUTE_WIDTHS.planning.altLine,
          },
          // Above every alternate line, planning's and navigation's alike: the
          // band paints the alternate's own congestion onto it.
          slot: "route-alt",
          order: 3,
        },
        {
          // Base filter only; `activeSpanFilter(currentAlongMeters)` is
          // applied dynamically below so a progress tick never re-creates
          // this layer.
          id: ACTIVE_LAYER,
          type: "line",
          source: SOURCE,
          filter: ["==", ["get", "variant"], "active"],
          layout: { "line-join": "round", "line-cap": "butt" },
          paint: { "line-color": color, "line-width": activeLineWidth },
          slot: "route-congestion",
          order: 1,
        },
        {
          // No filter needed: this source only ever holds the current span(s).
          // Same paint as `route-traffic-active` — it is the same road, just
          // drawn from a source that only carries the one span the driver is
          // presently inside.
          id: CURRENT_LAYER,
          type: "line",
          source: CURRENT_SOURCE,
          layout: { "line-join": "round", "line-cap": "butt" },
          paint: { "line-color": color, "line-width": activeLineWidth },
          slot: "route-congestion",
          order: 2,
        },
      ] satisfies SlottedLayer[],
    };
  }, [staticFeatures, currentFeatures, navigating, navWidths]);
  useMapLayerGroup(group);
  // Must run after `useMapLayerGroup` so its effect fires after the layer exists.
  useMapDynamicLineState(dynamicState);

  return null;
}
