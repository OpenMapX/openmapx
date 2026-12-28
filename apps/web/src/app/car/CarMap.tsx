"use client";
import { TrafficFlowLayer } from "@integrations/overlay-traffic-flow/map-layer";
import { RoadConditionsLayer } from "@integrations/road-conditions/map-layer";
import Box from "@mui/material/Box";
import { useColorScheme } from "@mui/material/styles";
import { geoJsonBBox, isOverSpeed, useNavigationStore } from "@openmapx/core";
import { supportsStaticCarCredit } from "@openmapx/core/attribution";
import type { CarPosition, CarPreview, CarViewport } from "@openmapx/core/navigation";
import { parseContributors } from "@openmapx/mobility-core/contributors";
import { type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { BaseAttributions } from "@/components/map/BaseAttributions";
import { ContextualOverlays } from "@/components/map/ContextualOverlays";
import { NavigationRouteLayer } from "@/components/map/layers/NavigationRouteLayer";
import { RouteTrafficLayer } from "@/components/map/layers/RouteTrafficLayer";
import { routeGeometryFeatures } from "@/components/map/layers/routeGeometryFeatures";
import { type RoutePillAnchor, routePillAnchors } from "@/components/map/layers/routePillAnchors";
import { MapCanvas } from "@/components/map/MapCanvas";
import { CurrentSpeedBadge } from "@/components/navigation/CurrentSpeedBadge";
import { SpeedLimitBadge } from "@/components/navigation/SpeedLimitBadge";
import { useMap } from "@/integration-api/map/MapContext";
import { useMapLayerGroup } from "@/integration-api/map/useMapLayerGroup";
import { useMapAttributionStore } from "@/integration-api/overlay/mapAttributionStore";
import { renderedMapAttributionTracker } from "@/integration-api/overlay/renderedMapAttributionTracker";
import { useRenderedMapAttributions } from "@/integration-api/overlay/useRenderedMapAttributions";
import { useMeasuredSpeed } from "@/lib/navigation/useMeasuredSpeed";
import { useNavCamera } from "@/lib/navigation/useNavCamera";
import { lineInView, lineOnMap } from "@/lib/routeOnMap";
import { useAttributionLogoAssets } from "@/lib/useAttributionLogoAssets";
import {
  BADGE_PX,
  CarCreditBand,
  CLEARANCE,
  type CreditProbe,
  type CreditSender,
  carCreditModel,
  carFrame,
  carSafeArea,
  createCreditReporter,
  type SpeedSize,
} from "./CarCreditBand";
import { carLabelSize, carLayout, fitCarBounds, routeLetter } from "./carSurface";
import { useCarPositionMarker } from "./useCarPositionMarker";

type Measurement = number | null | undefined;
function useBandHeight(band: object, reporter: ReturnType<typeof createCreditReporter>) {
  const [reading, record] = useState<{ band: object; height: Measurement }>();
  const measure = useMemo(
    () => (height: Measurement) => {
      if (height === undefined) reporter.invalidate();
      record({ band, height });
    },
    [band, reporter],
  );
  return [reading?.band === band ? reading.height : undefined, measure] as const;
}

/** The limit and the speed of the trip under way, by the same reading as on the phone. */
function TripSpeed({ limit, units }: { limit: number | null; units: "metric" | "imperial" }) {
  const speedMps = useMeasuredSpeed();
  const over = isOverSpeed(speedMps ?? 0, limit);
  return (
    <>
      <SpeedLimitBadge size={72} speedLimit={limit} units={units} over={over} />
      {speedMps !== null && (
        <CurrentSpeedBadge size={84} speedMps={speedMps} units={units} over={over} />
      )}
    </>
  );
}

export function CarMap({
  viewport,
  preview: requested,
  position,
  units,
  error,
  send,
  probe,
  frame,
}: {
  viewport: CarViewport;
  preview: CarPreview | null;
  position: CarPosition | null;
  units: "metric" | "imperial";
  error: (code: string) => void;
  send: CreditSender;
  probe: CreditProbe | null;
  frame: RefObject<CarViewport["stable"]>;
}) {
  const { setMode } = useColorScheme();
  const { mapRef, mapReady, styleVersion } = useMap();
  const currentLimit = useNavigationStore((s) => s.currentSpeedLimit);
  const active = useNavigationStore((s) => s.status !== "idle");
  const panned = useNavigationStore((s) => s.cameraMode === "free");
  const route = useNavigationStore((s) => s.route);
  const badge = useMemo(() => {
    if (!active || !currentLimit || !route || !("carSpeedLimitContributors" in route)) return;
    const sources = parseContributors(route.carSpeedLimitContributors);
    return sources?.every(supportsStaticCarCredit) ? sources : undefined;
  }, [route, active, currentLimit]);
  const limit = badge ? currentLimit : null;
  const layers = useMapAttributionStore((state) => state.byLayer);
  const resolve = useAttributionLogoAssets();
  const reporter = useMemo(() => createCreditReporter(send), [send]);
  const model = useMemo(() => {
    // Receipt identity alone does not capture style, route or intended speed layout changes.
    void styleVersion;
    void route;
    void units;
    // A new host probe requires fresh measurements even when its plan is unchanged.
    void probe;
    return carCreditModel(layers, requested, resolve, viewport.dark, panned, badge);
  }, [layers, requested, resolve, viewport, styleVersion, route, units, panned, probe, badge]);
  const installed =
    mapReady && Object.keys(layers).some((key) => key.startsWith("native-basemap:"));
  const [baseHeight, measureBase] = useBandHeight(model.base, reporter);
  const [previewHeight, measurePreview] = useBandHeight(model.preview, reporter);
  const [startHeight, measureStart] = useBandHeight(model.start, reporter);
  const speedRef = useRef<HTMLDivElement>(null);
  const [speedSize, setSpeedSize] = useState<SpeedSize | null>(null);
  useLayoutEffect(() => {
    const stack = speedRef.current;
    if (!stack) return;
    const measure = () => {
      const rect = stack.getBoundingClientRect();
      const next = { width: Math.ceil(rect.width), height: Math.ceil(rect.height) };
      setSpeedSize((old) => (old?.width === next.width && old.height === next.height ? old : next));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(stack);
    measure();
    return () => observer.disconnect();
  }, []);
  const area = useMemo(() => carSafeArea(viewport), [viewport]);
  const hasSpeed = active || position?.speedMps !== undefined;
  const baseFrame = useMemo(
    () => carFrame(viewport, baseHeight ?? null, hasSpeed ? speedSize : null),
    [viewport, baseHeight, hasSpeed, speedSize],
  );
  const candidateFrame = useMemo(
    () => carFrame(viewport, previewHeight ?? null, null, requested?.routes.length),
    [viewport, previewHeight, requested],
  );
  const intended = useMemo(
    () => carFrame(viewport, startHeight ?? null, speedSize),
    [viewport, startHeight, speedSize],
  );
  const pending =
    baseHeight === undefined ||
    !speedSize ||
    (!!requested?.routes.length && (startHeight === undefined || previewHeight === undefined));
  // Mount a new source only after its projected credits fit. Keep an existing
  // source staged while the tracker reports which of its features actually drew.
  const [staged, setStaged] = useState<CarPreview | null>(null);
  const preview =
    installed &&
    requested?.routes.length &&
    model.preview.text !== null &&
    model.start.text !== null &&
    (pending ? staged === requested : candidateFrame && intended)
      ? requested
      : null;
  useLayoutEffect(() => {
    if (!pending) setStaged(preview);
  }, [pending, preview]);
  const previewing = !!preview;
  useLayoutEffect(() => {
    // When a replacement cannot be shown, resume following the running trip.
    // Re-enter overview if the host later restores room for the preview.
    if (!active || pending || !requested?.routes.length || panned) return;
    const store = useNavigationStore.getState();
    const mode = previewing ? "overview" : "follow";
    if (store.cameraMode !== mode) store.setCameraMode(mode);
  }, [active, pending, requested, previewing, panned]);
  const reserved = previewing ? candidateFrame : baseFrame;
  const s = reserved ?? area;
  const layout = useMemo(() => carLayout({ ...viewport, stable: s }), [viewport, s]);
  useNavCamera(layout);
  useLayoutEffect(() => {
    frame.current = s;
  }, [s, frame]);
  useCarPositionMarker({ position: active || previewing ? null : position, stable: s });
  const surface = useRef<HTMLDivElement>(null);
  const [painted, setPainted] = useState<object | null>(null);
  const [labelAnchors, setLabelAnchors] = useState<RoutePillAnchor[]>([]);
  const ready = installed && !pending && !!reserved;
  const visible = ready && painted === model;
  const fits = visible && previewing && !!intended && labelAnchors.length === preview.routes.length;
  useLayoutEffect(() => {
    void model;
    void speedSize;
    reporter.invalidate();
    return () => reporter.invalidate();
  }, [reporter, model, speedSize]);
  useLayoutEffect(() => {
    if (!pending && (!ready || !previewing || visible)) reporter.update(probe, requested, fits);
  }, [pending, ready, previewing, visible, probe, requested, reporter, fits]);
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    const conceal = () => {
      if (surface.current) surface.current.style.visibility = "hidden";
      reporter.invalidate();
      setPainted(null);
    };
    const render = () => {
      // A render event runs after MapLibre paints but before the browser composites.
      // Keep that frame hidden until the exact captured owners have been measured.
      renderedMapAttributionTracker(map).refreshBeforePaint();
      if (useMapAttributionStore.getState().byLayer !== layers) {
        conceal();
        return;
      }
      if (!ready) return;
      const settled = ["car-preview", "car-preview-labels"].every((id) =>
        previewing ? !!map.getSource(id) && map.isSourceLoaded(id) : !map.getSource(id),
      );
      if (settled) setPainted(model);
    };
    map.on("render", render);
    map.on("styledataloading", conceal);
    map.triggerRepaint();
    return () => {
      map.off("render", render);
      map.off("styledataloading", conceal);
    };
  }, [mapRef, mapReady, layers, reporter, model, ready, previewing]);
  useEffect(() => {
    setMode(viewport.dark ? "dark" : "light");
  }, [viewport.dark, setMode]);
  useEffect(() => {
    void viewport;
    mapRef.current?.resize();
  }, [viewport, mapRef]);
  useEffect(() => {
    void styleVersion;
    const map = mapRef.current;
    if (!map || !mapReady) return;
    const apply = () => {
      for (const layer of map.getStyle().layers ?? []) {
        if (layer.type !== "symbol" || !layer.layout?.["text-field"]) continue;
        const enlarged = carLabelSize(layer.layout);
        map.setLayoutProperty(layer.id, "text-size", enlarged.textSize);
        if (enlarged.iconSize !== undefined)
          map.setLayoutProperty(layer.id, "icon-size", enlarged.iconSize);
      }
    };
    apply();
    map.on("style.load", apply);
    return () => {
      map.off("style.load", apply);
    };
  }, [mapRef, mapReady, styleVersion]);
  // Alternatives can snap to opposite sides of the date line at the same origin.
  const previewRoutes = useMemo(() => {
    const routes = preview?.routes ?? [];
    const origin = routes[0]?.coordinates[0];
    return routes.map((route) => ({ ...route, geometry: lineOnMap(route.coordinates, origin) }));
  }, [preview]);
  // Placed like the directions map's route pills: on visible geometry, apart from each
  // other, recomputed whenever the view settles (framing or a zoom from the controls).
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady || previewRoutes.length === 0) {
      setLabelAnchors([]);
      return;
    }
    const selected = preview && "selected" in preview ? preview.selected : 0;
    const place = () => {
      const center = map.getCenter().lng;
      setLabelAnchors(
        routePillAnchors(
          previewRoutes.map((route, routeIndex) => ({
            routeIndex,
            geometry: lineInView(route.geometry, center),
            width: BADGE_PX,
          })),
          selected,
          (coordinate) => map.project(coordinate),
          {
            width: viewport.width,
            height: viewport.height,
            insets: s,
          },
        ),
      );
    };
    place();
    map.on("moveend", place);
    return () => {
      map.off("moveend", place);
    };
  }, [preview, previewRoutes, mapReady, mapRef, viewport, s]);
  const group = useMemo(
    () => ({
      sources: {
        "car-preview-labels": {
          type: "geojson" as const,
          data: {
            type: "FeatureCollection" as const,
            features: labelAnchors.map(({ routeIndex, coordinate }) => ({
              type: "Feature" as const,
              properties: {
                letter: routeLetter(routeIndex),
                _mapAttributions: JSON.stringify(
                  preview?.routes[routeIndex]?.fieldContributors?.label ?? [],
                ),
                selected: preview && "selected" in preview && preview.selected === routeIndex,
              },
              geometry: { type: "Point" as const, coordinates: coordinate },
            })),
          },
        },
        "car-preview": {
          type: "geojson" as const,
          data: {
            type: "FeatureCollection" as const,
            features: previewRoutes.flatMap((route, index) =>
              routeGeometryFeatures(route, {
                selected: preview && "selected" in preview && preview.selected === index,
              }),
            ),
          },
        },
      },
      layers: [
        {
          id: "car-preview-lines",
          type: "line" as const,
          source: "car-preview",
          layout: {
            "line-cap": "round" as const,
            "line-join": "round" as const,
            // The selected route is drawn above the alternatives it overlaps.
            "line-sort-key": [
              "case",
              ["get", "selected"],
              1,
              0,
            ] as import("maplibre-gl").ExpressionSpecification,
          },
          paint: {
            "line-color": [
              "case",
              ["get", "selected"],
              "#1a73e8",
              "#8799b5",
            ] as import("maplibre-gl").ExpressionSpecification,
            "line-width": 9,
          },
          slot: "route-active" as const,
          order: 10,
        },
        // The same letters as the car's route list, on each route where it leaves the others,
        // above the base map's labels so a place name cannot hide one.
        {
          id: "car-preview-label-badges",
          type: "circle" as const,
          source: "car-preview-labels",
          paint: {
            "circle-radius": 17,
            "circle-color": [
              "case",
              ["get", "selected"],
              "#1a73e8",
              "#5f6f86",
            ] as import("maplibre-gl").ExpressionSpecification,
            "circle-stroke-color": "#ffffff",
            "circle-stroke-width": 3,
          },
          slot: "route-markers" as const,
          order: 30,
        },
        {
          id: "car-preview-label-letters",
          type: "symbol" as const,
          source: "car-preview-labels",
          layout: {
            "text-field": ["get", "letter"] as import("maplibre-gl").ExpressionSpecification,
            "text-font": ["Noto Sans Bold"],
            "text-size": 20,
            "text-allow-overlap": true,
            "text-ignore-placement": true,
          },
          paint: { "text-color": "#ffffff" },
          slot: "route-markers" as const,
          order: 31,
        },
      ],
    }),
    [preview, previewRoutes, labelAnchors],
  );
  useMapLayerGroup(preview ? group : null);
  useRenderedMapAttributions(
    "car-preview",
    ["car-preview-lines", "car-preview-label-badges", "car-preview-label-letters"],
    previewing,
  );
  useEffect(() => {
    const map = mapRef.current;
    if (panned || !mapReady || !map || !previewRoutes.length || !reserved) return;
    const bounds = geoJsonBBox({
      type: "MultiLineString",
      coordinates: previewRoutes.map((route) => route.geometry),
    });
    // Framing a preview is not a user zoom; follow mode keeps its own zoom afterwards.
    if (bounds) fitCarBounds(map, bounds, s, 0);
  }, [panned, previewRoutes, mapReady, mapRef, s, reserved]);
  return (
    <>
      <div
        ref={surface}
        style={{ position: "absolute", inset: 0, visibility: visible ? "visible" : "hidden" }}
      >
        <MapCanvas carSurface onSurfaceError={error} />
      </div>
      <BaseAttributions />
      <NavigationRouteLayer />
      {/* The phone's layer: on while driving via ContextualOverlays, or when the user enabled it. */}
      <RoadConditionsLayer />
      <RouteTrafficLayer navigationOnly />
      <TrafficFlowLayer />
      <ContextualOverlays />
      <Box
        ref={speedRef}
        aria-hidden
        sx={{
          position: "absolute",
          display: "flex",
          alignItems: "center",
          gap: 1,
          visibility: "hidden",
        }}
      >
        <SpeedLimitBadge size={72} speedLimit={100} units={units} />
        <Box sx={{ width: 84, height: 84 }} />
      </Box>
      <Box
        sx={{
          visibility: visible ? "visible" : "hidden",
          // Bottom right of the safe area, beside the map controls, as Google Maps places it.
          position: "absolute",
          right: area.right + CLEARANCE,
          bottom: area.bottom + (baseHeight ?? 0) + CLEARANCE,
          display: "flex",
          alignItems: "center",
          gap: 1,
          pointerEvents: "none",
        }}
      >
        {previewing ? null : active ? (
          <TripSpeed limit={limit} units={units} />
        ) : (
          position?.speedMps !== undefined && (
            <CurrentSpeedBadge size={84} speedMps={position.speedMps} units={units} over={false} />
          )
        )}
      </Box>
      <CarCreditBand
        band={model.base}
        viewport={viewport}
        visible={visible && !previewing}
        onMeasure={measureBase}
      />
      {requested?.routes.length ? (
        <>
          <CarCreditBand
            band={model.preview}
            viewport={viewport}
            visible={visible && previewing}
            onMeasure={measurePreview}
          />
          <CarCreditBand
            band={model.start}
            viewport={viewport}
            visible={false}
            onMeasure={measureStart}
          />
        </>
      ) : null}
    </>
  );
}
