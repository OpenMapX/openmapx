"use client";

import { upcomingManeuverIndex, useNavigationStore } from "@openmapx/core";
import type * as maplibregl from "maplibre-gl";
import { useMemo } from "react";
import { useMap } from "@/integration-api/map/MapContext";
import { getMapClickOwner } from "@/integration-api/map/mapClickOwnership";
import {
  EMPTY_FEATURE_COLLECTION,
  type MapLayerGroup,
  type SlottedLayer,
} from "@/integration-api/map/mapLayerGroup";
import { useNavigationSceneStore } from "@/integration-api/map/navigationScene";
import { useMapLayerGroup } from "@/integration-api/map/useMapLayerGroup";
import { useMapStyleEffect } from "@/integration-api/map/useMapStyleEffect";
import { useRenderedMapAttributions } from "@/integration-api/overlay/useRenderedMapAttributions";
import { useGroundRouteChange } from "@/lib/navigation/trip/useGroundRouteChange";
import { useNavRouteWidthLatitude } from "@/lib/navigation/useNavRouteWidthLatitude";
import { routeOnMap } from "@/lib/routeOnMap";
import { navRouteWidths, ROUTE_COLORS, ROUTE_WIDTHS } from "@/lib/routeStyle";
import { buildNavRouteLine, navRouteProgressFraction } from "./navRouteSplit";
import {
  routeGeometryFeatures,
  routeSegmentLayerId,
  routeSegmentProgress,
} from "./routeGeometryFeatures";
import type { DynamicLineState } from "./useMapDynamicLineState";
import { useMapDynamicLineState } from "./useMapDynamicLineState";

const SOURCE = "nav-route-source";
const TRAVELED = "nav-route-traveled";
export const NAV_ROUTE_REMAINING_LAYER_ID = "nav-route-remaining";
const REMAINING_CASING = "nav-route-remaining-casing";
// A faint copy of the remaining route above the 3D scene, so the part hidden
// behind buildings still shows through during 3D navigation.
const REMAINING_GHOST = "nav-route-remaining-ghost";
const GHOST_OPACITY = 0.35;

const ALT_SOURCE = "nav-route-alts-source";
const ALT = "nav-route-alts";
const PROPOSED = "nav-route-proposed";
const TRANSPARENT = "rgba(0,0,0,0)";

/**
 * A `step` progress gradient: `before` up to `progress`, then `after`, with
 * the `[from, to]` span (local fractions) transparent when given — the lane
 * highlight carries the route there instead.
 */
function progressGradient(
  before: string,
  progress: number,
  after: string,
  span: { from: number; to: number } | null,
): maplibregl.ExpressionSpecification {
  const plain = ["step", ["line-progress"], before, progress, after];
  if (!span || span.to <= progress || span.to <= span.from) {
    return plain as maplibregl.ExpressionSpecification;
  }
  if (span.from <= progress) {
    return [
      "step",
      ["line-progress"],
      before,
      progress,
      TRANSPARENT,
      span.to,
      after,
    ] as maplibregl.ExpressionSpecification;
  }
  return [
    "step",
    ["line-progress"],
    before,
    progress,
    after,
    span.from,
    TRANSPARENT,
    span.to,
    after,
  ] as maplibregl.ExpressionSpecification;
}

export function NavigationRouteLayer() {
  const mapContext = useMap();
  const { selectRoute } = useGroundRouteChange();
  const status = useNavigationStore((s) => s.status);
  const route = useNavigationStore((s) => s.route);
  const displayRoute = useMemo(() => route && routeOnMap(route), [route]);
  const routes = useNavigationStore((s) => s.routes);
  const offer = useNavigationStore((s) => s.routeOffer);
  const progress = useNavigationStore((s) => s.progress);
  const sceneActive = useNavigationSceneStore((s) => s.active);
  const highlightSpan = useNavigationSceneStore((s) => s.highlightSpan);
  const arrowSpan = useNavigationSceneStore((s) => s.arrowSpan);
  const widthLatitude = useNavRouteWidthLatitude();
  const widths = useMemo(() => navRouteWidths(widthLatitude), [widthLatitude]);
  // Cache the turf line + total length per route so the per-fix update below
  // doesn't re-walk the whole geometry every time the user moves.
  const navLine = useMemo(
    () => (displayRoute ? buildNavRouteLine(displayRoute.geometry) : null),
    [displayRoute],
  );

  // Upload captured geometry once per route; progress changes only paint.
  const activeFeatures = useMemo(
    () => ({
      type: "FeatureCollection" as const,
      features: status === "idle" || !displayRoute ? [] : routeGeometryFeatures(displayRoute, {}),
    }),
    [status, displayRoute],
  );
  const gradientGroups = useMemo(
    () =>
      activeFeatures.features.map((_, index) =>
        [
          TRAVELED,
          NAV_ROUTE_REMAINING_LAYER_ID,
          REMAINING_CASING,
          // Only while it exists: the tracker ignores a group whose members are
          // not all live line layers.
          ...(sceneActive ? [REMAINING_GHOST] : []),
        ].map((id) => routeSegmentLayerId(id, index)),
      ),
    [activeFeatures, sceneActive],
  );
  useRenderedMapAttributions(
    "nav-route",
    [...gradientGroups.flat(), ALT, PROPOSED],
    status !== "idle",
    {
      // Every group draws exactly one captured span. Its traveled/remaining
      // alpha union covers the span, including before/after its progress interval.
      complementaryGradientGroups: gradientGroups,
    },
  );

  // Where along the line (as a `line-progress` fraction, not a naive
  // geodesic ratio — see navRouteSplit.ts) the traveled/remaining boundary
  // sits. This is the only thing that changes per GPS fix.
  const progressFraction = useMemo(
    () => (navLine ? navRouteProgressFraction(navLine, progress?.alongMeters ?? 0) : 0),
    [navLine, progress?.alongMeters],
  );

  // `step`, not `interpolate`: MapLibre's line renderer only sizes the
  // gradient texture from the line's actual on-screen length and samples it
  // with `gl.NEAREST` when the expression is a step interpolant
  // (`stepInterpolant` in `line_style_layer.ts`). An `interpolate` gradient
  // always uses a flat 256px texture with linear filtering, which would
  // quantize and blur the traveled/remaining boundary into a visible ramp
  // instead of the hard edge the driver sees today.
  const dynamicState = useMemo<DynamicLineState>(() => {
    const paint: NonNullable<DynamicLineState["paint"]> = {};
    const toLocal = (feature: (typeof activeFeatures.features)[number], fraction: number): number =>
      routeSegmentProgress(
        feature.properties,
        navLine?.mercatorCumulative ?? [],
        navLine?.mercatorTotal ?? 0,
        fraction,
      );
    // Where the lane highlight and the raised arrow carry the route, the route
    // line, its casing and its ghost all step aside: a lane-wide line left on
    // the centre line would read as another lane, and the ghost's tint would
    // turn the white arrow blue. The two spans meet, so one stretch covers both.
    // Nothing paints the route there, so the attribution union has a gap; that
    // only ever over-credits.
    // Only the highlight for this route's upcoming turn, as the arrow and the
    // puck read it: one left behind for another turn would hide the route there.
    const upcoming = route?.steps?.length
      ? upcomingManeuverIndex(progress?.currentStepIndex ?? 0, route.steps.length)
      : undefined;
    const highlight =
      highlightSpan &&
      (highlightSpan.route === undefined || highlightSpan.route === route) &&
      (highlightSpan.stepIndex === undefined ||
        upcoming === undefined ||
        highlightSpan.stepIndex === upcoming)
        ? highlightSpan
        : null;
    const spans = [highlight, arrowSpan].filter(
      (span): span is { fromAlong: number; toAlong: number } => span !== null,
    );
    const carried =
      spans.length > 0
        ? {
            fromAlong: Math.min(...spans.map((span) => span.fromAlong)),
            toAlong: Math.max(...spans.map((span) => span.toAlong)),
          }
        : null;
    activeFeatures.features.forEach((feature, index) => {
      const localProgress = toLocal(feature, progressFraction);
      const span =
        carried && navLine
          ? {
              from: toLocal(feature, navRouteProgressFraction(navLine, carried.fromAlong)),
              to: toLocal(feature, navRouteProgressFraction(navLine, carried.toAlong)),
            }
          : null;
      paint[routeSegmentLayerId(TRAVELED, index)] = {
        "line-gradient": progressGradient(ROUTE_COLORS.traveled, localProgress, TRANSPARENT, null),
      };
      paint[routeSegmentLayerId(NAV_ROUTE_REMAINING_LAYER_ID, index)] = {
        "line-gradient": progressGradient(TRANSPARENT, localProgress, ROUTE_COLORS.active, span),
      };
      paint[routeSegmentLayerId(REMAINING_CASING, index)] = {
        "line-gradient": progressGradient(TRANSPARENT, localProgress, ROUTE_COLORS.casing, span),
      };
      if (sceneActive) {
        paint[routeSegmentLayerId(REMAINING_GHOST, index)] = {
          "line-gradient": progressGradient(TRANSPARENT, localProgress, ROUTE_COLORS.active, span),
        };
      }
    });
    return { paint };
  }, [
    activeFeatures,
    navLine,
    progressFraction,
    highlightSpan,
    arrowSpan,
    sceneActive,
    route,
    progress?.currentStepIndex,
  ]);

  const altFeatures = useMemo(() => {
    if (status === "idle") return EMPTY_FEATURE_COLLECTION;
    const alts = routes.flatMap((r, i) =>
      i === 0 ? [] : routeGeometryFeatures(routeOnMap(r), { routeIndex: i, kind: "alt" }),
    );
    const proposed = offer
      ? routeGeometryFeatures(routeOnMap(offer.route), { kind: "proposed" })
      : [];
    return { type: "FeatureCollection" as const, features: [...alts, ...proposed] };
  }, [status, routes, offer]);

  // Each layer's slot, not its creation order, puts the alternates beneath the
  // active route. The order values deliberately sit above the ones `RouteLayer`
  // uses in the same two slots: equal values would tie, and a tie is resolved by
  // whichever registered first — the very race the slot registry exists to remove.
  const group = useMemo<MapLayerGroup>(
    () => ({
      sources: {
        [ALT_SOURCE]: { type: "geojson", data: altFeatures },
        // `lineMetrics` is what makes `["line-progress"]` available to the
        // gradients in `dynamicState` above.
        [SOURCE]: { type: "geojson", lineMetrics: true, data: activeFeatures },
      },
      layers: [
        {
          id: ALT,
          type: "line",
          source: ALT_SOURCE,
          filter: ["!=", ["get", "kind"], "proposed"],
          layout: { "line-cap": "round", "line-join": "round" },
          paint: {
            "line-color": ROUTE_COLORS.navAlt,
            "line-width": ROUTE_WIDTHS.nav.altLine,
            "line-opacity": 0.55,
          },
          slot: "route-alt",
          order: 2,
        },
        {
          id: PROPOSED,
          type: "line",
          source: ALT_SOURCE,
          filter: ["==", ["get", "kind"], "proposed"],
          layout: { "line-cap": "round", "line-join": "round" },
          paint: {
            "line-color": ROUTE_COLORS.proposed,
            "line-width": ROUTE_WIDTHS.nav.altLine,
            "line-dasharray": [2, 1],
          },
          slot: "route-alt",
          order: 4,
        },
        ...activeFeatures.features.flatMap(
          (_, index) =>
            [
              {
                id: routeSegmentLayerId(REMAINING_CASING, index),
                type: "line",
                source: SOURCE,
                filter: ["==", ["get", "geometryPart"], index],
                layout: { "line-cap": "round", "line-join": "round" },
                // `line-color` is the fallback shown for the one tick before the
                // gradient in `dynamicState` lands.
                paint: { "line-color": ROUTE_COLORS.casing, "line-width": widths.casing },
                slot: "route-active",
                order: 2,
              },
              {
                id: routeSegmentLayerId(TRAVELED, index),
                type: "line",
                source: SOURCE,
                filter: ["==", ["get", "geometryPart"], index],
                layout: { "line-cap": "round", "line-join": "round" },
                paint: {
                  "line-color": ROUTE_COLORS.traveled,
                  "line-width": widths.traveled,
                  "line-opacity": 0.7,
                },
                slot: "route-active",
                order: 3,
              },
              {
                id: routeSegmentLayerId(NAV_ROUTE_REMAINING_LAYER_ID, index),
                type: "line",
                source: SOURCE,
                filter: ["==", ["get", "geometryPart"], index],
                layout: { "line-cap": "round", "line-join": "round" },
                paint: {
                  "line-color": ROUTE_COLORS.active,
                  "line-width": widths.line,
                },
                slot: "route-active",
                order: 4,
              },
              ...(sceneActive
                ? [
                    {
                      id: routeSegmentLayerId(REMAINING_GHOST, index),
                      type: "line",
                      source: SOURCE,
                      filter: ["==", ["get", "geometryPart"], index],
                      layout: { "line-cap": "round", "line-join": "round" },
                      paint: {
                        // Transparent until its progress gradient lands, so the
                        // first frame never paints the travelled part.
                        "line-color": TRANSPARENT,
                        "line-width": widths.line,
                        "line-opacity": GHOST_OPACITY,
                      },
                      slot: "route-ghost",
                      order: 0,
                    } satisfies SlottedLayer,
                  ]
                : []),
            ] satisfies SlottedLayer[],
        ),
      ] satisfies SlottedLayer[],
    }),
    [activeFeatures, altFeatures, widths, sceneActive],
  );
  useMapLayerGroup(group);
  // Must run after `useMapLayerGroup` so its effect fires after the layers
  // it targets exist.
  useMapDynamicLineState(dynamicState);

  // Tap an alternative to switch to it; show a pointer cursor over one.
  // Bound once the map is ready (it is created after this component mounts)
  // and again if the map instance is replaced or the installed app connects.
  useMapStyleEffect(
    mapContext,
    (map) => {
      const onClick = (e: maplibregl.MapLayerMouseEvent) => {
        if (getMapClickOwner(e)) return;
        const idx = e.features?.[0]?.properties?.routeIndex;
        if (typeof idx === "number") void selectRoute(idx);
      };
      const onEnter = () => {
        map.getCanvas().style.cursor = "pointer";
      };
      const onLeave = () => {
        map.getCanvas().style.cursor = "";
      };
      map.on("click", ALT, onClick);
      map.on("mouseenter", ALT, onEnter);
      map.on("mouseleave", ALT, onLeave);
      return () => {
        map.off("click", ALT, onClick);
        map.off("mouseenter", ALT, onEnter);
        map.off("mouseleave", ALT, onLeave);
      };
    },
    { deps: [selectRoute] },
  );

  return null;
}
