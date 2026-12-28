"use client";

import { useNavigationStore, useOverlayExclusion } from "@openmapx/core";
import {
  contributorKey,
  contributorsForField,
  contributorsForRecordFields,
  readCapturedContributors,
  readCapturedFieldContributors,
  serializeContributors,
  snapshotContributors,
} from "@openmapx/mobility-core/contributors";
import type { LiveTransitVehicle, ServiceAlert } from "@openmapx/mobility-core/transit";
import type { GeoJSONFeatureDiff, GeoJSONSourceDiff } from "maplibre-gl";
import * as maplibregl from "maplibre-gl";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { labelPaint, useDarkMap } from "@/integration-api/map/labelPaint";
import { useMap } from "@/integration-api/map/MapContext";
import type { MapOverlayInteractionEvent } from "@/integration-api/map/mapInteractionArbiter";
import { EMPTY_FEATURE_COLLECTION, type MapLayerGroup } from "@/integration-api/map/mapLayerGroup";
import {
  loadTransitVehicleMarkers,
  modeColor,
  transitVehicleIconExpression,
} from "@/integration-api/map/transitMarkers";
import { useGeoJsonSourceDataBridge } from "@/integration-api/map/useGeoJsonSourceDataBridge";
import { useMapLayerGroup } from "@/integration-api/map/useMapLayerGroup";
import { useMapOverlayInteraction } from "@/integration-api/map/useMapOverlayInteraction";
import { useOverlayMinZoom } from "@/integration-api/overlay/overlayZoomGate";
import { useOverlayInForeground } from "@/integration-api/overlay/useOverlayInForeground";
import { useRenderedMapAttributions } from "@/integration-api/overlay/useRenderedMapAttributions";
import { useEnv } from "@/integration-api/runtime/EnvProvider";
import { isFreshVehicleObservation } from "./freshness";
import { LiveTransitPopup, type ParsedVehicle } from "./popup";
import { useLiveTransitStore } from "./store";
import type { LiveTransitSnapshot } from "./types.js";

const SOURCE_ID = "live-transit-source";
const ICON_LAYER = "live-transit-icon";
const LABEL_LAYER = "live-transit-label";
const RING_LAYER = "live-transit-onroute-ring";
// A filter that matches no feature: used to hide the on-route ring when the
// user isn't following a transit itinerary.
const MATCH_NONE: maplibregl.FilterSpecification = ["==", ["get", "tripId"], " "];
const POLL_MS = 15_000;
const MOVE_ANIMATION_MS = 1_100;
const POSITION_EPSILON = 0.00001;

type AlertSeverity = "info" | "warning" | "severe" | "critical";

type VehicleFeature = GeoJSON.Feature<
  GeoJSON.Point,
  {
    _mapAttributions: string;
    _mapFieldAttributions?: string;
    id: string;
    sourceId: string;
    mode: string;
    displayLabel: string;
    secondaryLabel: string;
    routeId: string;
    currentStopId: string;
    bearing: number;
    speedKmh: number | null;
    updatedAt: string;
    alertCount: number;
    alertSeverity: string;
    positionKind: string;
    tripId: string;
  }
> & { id: string };

function severityRank(severity: AlertSeverity): number {
  if (severity === "critical") return 4;
  if (severity === "severe") return 3;
  if (severity === "warning") return 2;
  return 1;
}

function easeInOutCubic(t: number): number {
  if (t < 0.5) return 4 * t * t * t;
  return 1 - (-2 * t + 2) ** 3 / 2;
}

function lerp(from: number, to: number, t: number): number {
  return from + (to - from) * t;
}

function lerpMaybe(
  from: number | undefined,
  to: number | undefined,
  t: number,
): number | undefined {
  if (from == null) return to;
  if (to == null) return from;
  return lerp(from, to, t);
}

function interpolateBearing(
  from: number | undefined,
  to: number | undefined,
  t: number,
): number | undefined {
  if (from == null) return to;
  if (to == null) return from;
  const delta = ((to - from + 540) % 360) - 180;
  return (from + delta * t + 360) % 360;
}

const TRANSITION_FIELDS = ["lat", "lng", "bearing", "speed"] as const;
const DISPLAYED_TRANSITION_FIELDS = [
  "lat",
  "lng",
  "mode",
  "bearing",
  "positionKind",
  "displayLabel",
  "tripId",
  "updatedAt",
  "secondaryLabel",
  "codespaceId",
  "speed",
] as const;

type ContributorOverride = {
  fieldContributors?: ParsedVehicle["fieldContributors"];
  contributors?: ParsedVehicle["contributors"];
};

type ContributorPhase = "initial" | "blended" | "target";

interface AnimatedVehicleEntry {
  index: number;
  id: string;
  previous: ParsedVehicle;
  target: ParsedVehicle;
  targetFeature: VehicleFeature;
  initial: ContributorOverride;
  blended: ContributorOverride;
  initialProps: VehicleFeature["properties"];
  blendedProps: VehicleFeature["properties"];
  prevLng: number;
  prevLat: number;
  prevBearing: number;
  prevSpeedKmh: number | null;
  prevAttributions: string;
  prevFieldAttributions: string | undefined;
}

interface ActiveAnimation {
  targetVehicles: ParsedVehicle[];
  animated: AnimatedVehicleEntry[];
  animatedById: Map<string, AnimatedVehicleEntry>;
  targetById: Map<string, ParsedVehicle>;
  frameFeatures: VehicleFeature[];
  hasRenderedFrame: boolean;
  lastEased: number;
  lastPopupPhase: ContributorPhase | null;
  lastPopupSpeedKmh: number | null | undefined;
  lastPopupVehicleId: string | null;
}

function computeTransitionContributorPhases(
  previous: ParsedVehicle,
  target: ParsedVehicle,
): { initial: ContributorOverride; blended: ContributorOverride } {
  const same = (
    a: ReturnType<typeof snapshotContributors>,
    b: ReturnType<typeof snapshotContributors>,
  ) =>
    a.length === b.length &&
    a.every((receipt, index) => {
      const other = b[index];
      return other !== undefined && contributorKey(receipt) === contributorKey(other);
    });
  const capture = (start: boolean): ContributorOverride => {
    const changes: Record<string, ReturnType<typeof snapshotContributors>> = {};
    for (const field of TRANSITION_FIELDS) {
      const from = previous[field];
      const to = target[field];
      // Nullable endpoints are retained rather than interpolated by lerpMaybe.
      if (from == null || from === to) continue;
      const a = contributorsForField(previous, field);
      const b = contributorsForField(target, field);
      const selected = start || to == null ? a : snapshotContributors(a, b);
      if (!same(selected, b)) changes[field] = selected;
    }
    if (!Object.keys(changes).length) return {};
    const fieldContributors = {
      ...Object.fromEntries(
        DISPLAYED_TRANSITION_FIELDS.map((field) => [field, contributorsForField(target, field)]),
      ),
      ...target.fieldContributors,
      ...changes,
    };
    return {
      fieldContributors,
      contributors: snapshotContributors(target.contributors ?? [], ...Object.values(changes)),
    };
  };
  const unchanged =
    previous.fieldContributors === undefined &&
    target.fieldContributors === undefined &&
    same(
      snapshotContributors(previous.contributors ?? []),
      snapshotContributors(target.contributors ?? []),
    );
  return unchanged
    ? { initial: {}, blended: {} }
    : { initial: capture(true), blended: capture(false) };
}

/** Prepare receipt ownership once per snapshot update, never inside the animation loop. */
export function prepareVehicleTransition(previous: ParsedVehicle, target: ParsedVehicle) {
  if (TRANSITION_FIELDS.every((field) => previous[field] === target[field])) return () => target;
  const { initial, blended } = computeTransitionContributorPhases(previous, target);
  return (progress: number): ParsedVehicle => {
    if (progress >= 1) return target;
    const speed = lerpMaybe(previous.speed, target.speed, progress);
    return {
      ...target,
      ...(progress <= 0 ? initial : blended),
      lat: lerp(previous.lat, target.lat, progress),
      lng: lerp(previous.lng, target.lng, progress),
      bearing: interpolateBearing(previous.bearing, target.bearing, progress),
      speed,
      speedKmh: speed != null ? Math.round(speed * 3.6) : target.speedKmh,
    };
  };
}

function materializeAnimatedVehicle(entry: AnimatedVehicleEntry, eased: number): ParsedVehicle {
  if (eased >= 1) return entry.target;
  const speed = lerpMaybe(entry.previous.speed, entry.target.speed, eased);
  return {
    ...entry.target,
    ...(eased <= 0 ? entry.initial : entry.blended),
    lat: lerp(entry.previous.lat, entry.target.lat, eased),
    lng: lerp(entry.previous.lng, entry.target.lng, eased),
    bearing: interpolateBearing(entry.previous.bearing, entry.target.bearing, eased),
    speed,
    speedKmh: speed != null ? Math.round(speed * 3.6) : entry.target.speedKmh,
  };
}

function buildPhaseProperties(
  target: ParsedVehicle,
  targetProps: VehicleFeature["properties"],
  override: ContributorOverride,
): VehicleFeature["properties"] {
  if (override.fieldContributors === undefined && override.contributors === undefined) {
    return targetProps;
  }
  const merged = { ...target, ...override };
  return {
    ...targetProps,
    _mapAttributions: serializeContributors(
      contributorsForRecordFields(merged, [
        "lat",
        "lng",
        "mode",
        "bearing",
        "displayLabel",
        "tripId",
        "positionKind",
      ]),
    ),
    ...(merged.fieldContributors === undefined
      ? {}
      : {
          _mapFieldAttributions: JSON.stringify(
            readCapturedFieldContributors(merged.fieldContributors),
          ),
        }),
  };
}

function getOrCreateFeature(
  vehicle: ParsedVehicle,
  features: WeakMap<ParsedVehicle, VehicleFeature>,
): VehicleFeature {
  let feature = features.get(vehicle);
  if (!feature) {
    feature = toFeature(vehicle);
    features.set(vehicle, feature);
  }
  return feature;
}

function hasPositionChange(previous: ParsedVehicle, next: ParsedVehicle): boolean {
  return (
    Math.abs(previous.lat - next.lat) > POSITION_EPSILON ||
    Math.abs(previous.lng - next.lng) > POSITION_EPSILON
  );
}

interface IndexedAlert {
  readonly pos: number;
  readonly alert: ServiceAlert;
}

interface VehicleAlertIndex {
  readonly byRouteId: ReadonlyMap<string, readonly IndexedAlert[]>;
  readonly byStopId: ReadonlyMap<string, readonly IndexedAlert[]>;
}

function buildVehicleAlertIndex(alerts: LiveTransitSnapshot["alerts"]): VehicleAlertIndex | null {
  if (alerts.length === 0) return null;
  const sorted = alerts.slice().sort((a, b) => severityRank(b.severity) - severityRank(a.severity));
  const byRouteId = new Map<string, IndexedAlert[]>();
  const byStopId = new Map<string, IndexedAlert[]>();
  for (let pos = 0; pos < sorted.length; pos++) {
    const alert = sorted[pos];
    if (!alert) continue;
    const indexed: IndexedAlert = { pos, alert };
    for (const routeId of alert.affectedRouteIds) {
      if (!routeId) continue;
      const bucket = byRouteId.get(routeId);
      if (!bucket) {
        byRouteId.set(routeId, [indexed]);
      } else if (bucket[bucket.length - 1]?.pos !== pos) {
        bucket.push(indexed);
      }
    }
    for (const stopId of alert.affectedStopIds) {
      if (!stopId) continue;
      const bucket = byStopId.get(stopId);
      if (!bucket) {
        byStopId.set(stopId, [indexed]);
      } else if (bucket[bucket.length - 1]?.pos !== pos) {
        bucket.push(indexed);
      }
    }
  }
  return { byRouteId, byStopId };
}

function collectVehicleAlertsFromIndex(
  vehicle: LiveTransitVehicle,
  index: VehicleAlertIndex | null,
): LiveTransitSnapshot["alerts"] {
  if (!index) return [];
  const routeBucket = vehicle.routeId ? index.byRouteId.get(vehicle.routeId) : undefined;
  const stopBucket = vehicle.currentStopId ? index.byStopId.get(vehicle.currentStopId) : undefined;
  if (!routeBucket) {
    return stopBucket ? stopBucket.map((entry) => entry.alert) : [];
  }
  if (!stopBucket) {
    return routeBucket.map((entry) => entry.alert);
  }
  const merged: ServiceAlert[] = [];
  let i = 0;
  let j = 0;
  while (i < routeBucket.length && j < stopBucket.length) {
    const r = routeBucket[i];
    const s = stopBucket[j];
    if (!r || !s) break;
    if (r.pos < s.pos) {
      merged.push(r.alert);
      i++;
    } else if (s.pos < r.pos) {
      merged.push(s.alert);
      j++;
    } else {
      merged.push(r.alert);
      i++;
      j++;
    }
  }
  while (i < routeBucket.length) {
    const r = routeBucket[i++];
    if (r) merged.push(r.alert);
  }
  while (j < stopBucket.length) {
    const s = stopBucket[j++];
    if (s) merged.push(s.alert);
  }
  return merged;
}

export function toParsedVehicles(snapshot: LiveTransitSnapshot | null): ParsedVehicle[] {
  if (!snapshot || snapshot.vehicles.length === 0) return [];
  const alertIndex = buildVehicleAlertIndex(snapshot.alerts);
  const parsed: ParsedVehicle[] = [];
  for (const vehicle of snapshot.vehicles) {
    if (!isFreshVehicleObservation(vehicle.updatedAt)) continue;
    parsed.push({
      ...vehicle,
      speedKmh: vehicle.speed != null ? Math.round(vehicle.speed * 3.6) : null,
      color: modeColor(vehicle.mode),
      alerts: collectVehicleAlertsFromIndex(vehicle, alertIndex),
    });
  }
  return parsed;
}

const VEHICLE_MAP_FIELDS: Readonly<Record<string, readonly string[]>> = {
  [ICON_LAYER]: ["lat", "lng", "mode", "bearing", "positionKind"],
  [LABEL_LAYER]: ["lat", "lng", "displayLabel"],
  [RING_LAYER]: ["lat", "lng", "tripId"],
};

/** Preserve one shared snapshot in ordinary features, projecting optional field ownership per painted layer. */
export function vehicleMapContributors(feature: {
  properties: Record<string, unknown>;
  layer: { id: string };
}) {
  const fields = readCapturedFieldContributors(feature.properties._mapFieldAttributions);
  return fields === undefined
    ? (readCapturedContributors(feature.properties._mapAttributions) ?? [])
    : contributorsForRecordFields(
        { fieldContributors: fields },
        VEHICLE_MAP_FIELDS[feature.layer.id] ?? [],
      );
}

export function toFeature(vehicle: ParsedVehicle): VehicleFeature {
  return {
    id: vehicle.id,
    type: "Feature",
    geometry: { type: "Point", coordinates: [vehicle.lng, vehicle.lat] },
    properties: {
      _mapAttributions: serializeContributors(
        contributorsForRecordFields(vehicle, [
          "lat",
          "lng",
          "mode",
          "bearing",
          "displayLabel",
          "tripId",
          "positionKind",
        ]),
      ),
      ...(vehicle.fieldContributors === undefined
        ? {}
        : {
            _mapFieldAttributions: JSON.stringify(
              readCapturedFieldContributors(vehicle.fieldContributors),
            ),
          }),
      id: vehicle.id,
      sourceId: vehicle.sourceId,
      mode: vehicle.mode,
      displayLabel: vehicle.displayLabel,
      secondaryLabel: vehicle.secondaryLabel ?? "",
      routeId: vehicle.routeId ?? "",
      currentStopId: vehicle.currentStopId ?? "",
      bearing: vehicle.bearing ?? 0,
      speedKmh: vehicle.speedKmh,
      updatedAt: vehicle.updatedAt,
      alertCount: vehicle.alerts.length,
      alertSeverity: vehicle.alerts[0]?.severity ?? "",
      positionKind: vehicle.positionKind,
      tripId: vehicle.tripId ?? "",
    },
  };
}

function buildGeoJson(features: Map<string, VehicleFeature>) {
  return {
    type: "FeatureCollection" as const,
    features: [...features.values()],
  };
}

function buildFeatureMap(
  vehicles: ParsedVehicle[],
  features: WeakMap<ParsedVehicle, VehicleFeature>,
): Map<string, VehicleFeature> {
  const next = new Map<string, VehicleFeature>();
  for (const vehicle of vehicles) {
    let feature = features.get(vehicle);
    if (!feature) {
      feature = toFeature(vehicle);
      features.set(vehicle, feature);
    }
    next.set(vehicle.id, feature);
  }
  return next;
}

function buildSourceDiff(
  previous: Map<string, VehicleFeature>,
  next: Map<string, VehicleFeature>,
): GeoJSONSourceDiff | null {
  const remove: Array<string | number> = [];
  const add: VehicleFeature[] = [];
  const update: GeoJSONFeatureDiff[] = [];

  for (const id of previous.keys()) {
    if (!next.has(id)) remove.push(id);
  }

  for (const [id, feature] of next) {
    const previousFeature = previous.get(id);
    if (!previousFeature) {
      add.push(feature);
      continue;
    }
    if (previousFeature === feature) continue;
    const [lng, lat] = feature.geometry.coordinates;
    const [oldLng, oldLat] = previousFeature.geometry.coordinates;
    const moved = lng !== oldLng || lat !== oldLat;
    const changed = [];
    for (const key of Object.keys(feature.properties) as Array<
      keyof VehicleFeature["properties"]
    >) {
      const value = feature.properties[key];
      if (value !== previousFeature.properties[key]) changed.push({ key, value });
    }
    // A snapshot can switch back from field-specific credit to one receipt.
    const removed =
      previousFeature.properties._mapFieldAttributions !== undefined &&
      feature.properties._mapFieldAttributions === undefined;
    if (!moved && !changed.length && !removed) continue;
    update.push({
      id,
      ...(moved ? { newGeometry: feature.geometry } : {}),
      ...(changed.length ? { addOrUpdateProperties: changed } : {}),
      ...(removed ? { removeProperties: ["_mapFieldAttributions"] } : {}),
    });
  }

  if (remove.length === 0 && add.length === 0 && update.length === 0) return null;

  return {
    ...(remove.length > 0 ? { remove } : {}),
    ...(add.length > 0 ? { add } : {}),
    ...(update.length > 0 ? { update } : {}),
  };
}

function liveTransitGroup(
  minZoom: number,
  activeTripIds: readonly string[],
  dark: boolean,
): MapLayerGroup {
  return {
    sources: {
      [SOURCE_ID]: { type: "geojson", data: EMPTY_FEATURE_COLLECTION, promoteId: "id" },
    },
    // Registers every mode's marker; the bus marker doubles as the fallback icon.
    images: { "tv-bus": loadTransitVehicleMarkers },
    layers: [
      // On-route highlight ring, drawn beneath the vehicle icons, for the
      // vehicles on the itinerary the user is following.
      {
        id: RING_LAYER,
        minzoom: minZoom,
        type: "circle",
        source: SOURCE_ID,
        filter:
          activeTripIds.length > 0
            ? ["in", ["get", "tripId"], ["literal", activeTripIds]]
            : MATCH_NONE,
        slot: "overlay-points",
        order: 14,
        paint: {
          "circle-radius": ["interpolate", ["linear"], ["zoom"], 8, 12, 14, 18],
          "circle-color": "rgba(0,0,0,0)",
          "circle-stroke-color": "#111827",
          "circle-stroke-width": 3,
        },
      },
      {
        id: ICON_LAYER,
        minzoom: minZoom,
        type: "symbol",
        source: SOURCE_ID,
        slot: "overlay-markers",
        order: 9,
        layout: {
          "icon-image": transitVehicleIconExpression() as maplibregl.ExpressionSpecification,
          "icon-size": ["interpolate", ["linear"], ["zoom"], 5, 0.42, 8, 0.68, 12, 0.95],
          "icon-allow-overlap": true,
          "icon-ignore-placement": true,
          "icon-rotate": ["get", "bearing"],
          "icon-rotation-alignment": "map",
        },
        paint: {
          // Schedule-interpolated positions (MOTIS map/trips) are shown dimmer
          // than genuine GPS observations to signal they are estimated.
          "icon-opacity": [
            "case",
            ["==", ["get", "positionKind"], "interpolated"],
            0.55,
            1,
          ] as maplibregl.ExpressionSpecification,
        },
      },
      {
        id: LABEL_LAYER,
        type: "symbol",
        source: SOURCE_ID,
        minzoom: Math.max(9, minZoom),
        slot: "overlay-markers",
        order: 10,
        layout: {
          "text-field": ["get", "displayLabel"],
          "text-size": 11,
          "text-offset": [0, 1.8],
          "text-anchor": "top",
          "text-optional": true,
          "text-allow-overlap": true,
          "text-ignore-placement": true,
        },
        paint: labelPaint(dark),
      },
    ],
  };
}

function collectFilterOptions(vehicles: ParsedVehicle[]) {
  return {
    providers: new Set(vehicles.map((vehicle) => vehicle.sourceId)),
    modes: new Set(vehicles.map((vehicle) => vehicle.mode)),
    codespaces: new Set(
      vehicles
        .map((vehicle) => vehicle.codespaceId)
        .filter((value): value is string => Boolean(value)),
    ),
  };
}

function vehicleMatchesFilters(
  vehicle: ParsedVehicle,
  excludedProviders: Set<string>,
  excludedModes: Set<string>,
  excludedCodespaces: Set<string>,
): boolean {
  if (excludedProviders.has(vehicle.sourceId)) return false;
  if (excludedModes.has(vehicle.mode)) return false;
  if (vehicle.codespaceId && excludedCodespaces.has(vehicle.codespaceId)) return false;
  return true;
}

export function LiveTransitLayer() {
  const { mapRef, mapReady, styleVersion } = useMap();
  const dark = useDarkMap();
  // Declared in this integration's manifest, the same gate the layer selector
  // applies: below it we stop polling and clear the vehicles, so a
  // country-sized viewport can't accumulate thousands of markers.
  const minFetchZoom = useOverlayMinZoom("live-transit");
  const env = useEnv();
  const layerVisible = useLiveTransitStore((s) => s.layerVisible);
  useRenderedMapAttributions("live-transit", [ICON_LAYER, LABEL_LAYER, RING_LAYER], layerVisible, {
    resolveFeatureContributors: vehicleMapContributors,
  });
  const excludedProviders = useLiveTransitStore((s) => s.excludedProviders);
  const excludedModes = useLiveTransitStore((s) => s.excludedModes);
  const excludedCodespaces = useLiveTransitStore((s) => s.excludedCodespaces);
  const setLoading = useLiveTransitStore((s) => s.setLoading);
  const setVehicleCounts = useLiveTransitStore((s) => s.setVehicleCounts);
  const setLastUpdated = useLiveTransitStore((s) => s.setLastUpdated);
  const setAvailableFilters = useLiveTransitStore((s) => s.setAvailableFilters);
  const resetSnapshotMeta = useLiveTransitStore((s) => s.resetSnapshotMeta);
  const selectVehicle = useLiveTransitStore((s) => s.selectVehicle);

  useOverlayExclusion("live-transit", layerVisible);

  // Trip ids of the itinerary the user is currently following, so the vehicle
  // they are riding (and the ones they are heading for) get a highlight ring.
  const navKind = useNavigationStore((s) => s.kind);
  const navStatus = useNavigationStore((s) => s.status);
  const navItinerary = useNavigationStore((s) => s.itinerary);
  const activeTripIds = useMemo(
    () =>
      navKind === "transit" && navStatus !== "idle"
        ? (navItinerary?.legs ?? [])
            .map((leg) => leg.tripId)
            .filter((id): id is string => Boolean(id))
        : [],
    [navKind, navStatus, navItinerary],
  );

  const [snapshot, setSnapshot] = useState<LiveTransitSnapshot | null>(null);
  const [renderVehicles, setRenderVehicles] = useState<ParsedVehicle[]>([]);
  const popupRef = useRef<maplibregl.Popup | null>(null);
  const [popupContent, setPopupContent] = useState<{
    container: HTMLElement;
    vehicle: ParsedVehicle;
  } | null>(null);
  const popupVehicleIdRef = useRef<string | null>(null);
  const animationFrameRef = useRef<number | null>(null);
  const activeAnimationRef = useRef<ActiveAnimation | null>(null);
  const renderVehiclesRef = useRef<ParsedVehicle[]>([]);
  // Stationary vehicles retain identity throughout an animation. Reuse
  // their serialized credits without retaining completed frames.
  const features = useRef(new WeakMap<ParsedVehicle, VehicleFeature>());
  const sourceFeaturesRef = useRef<Map<string, VehicleFeature>>(new Map());
  const lastPublishedVehiclesRef = useRef<ParsedVehicle[] | null>(null);
  const { publish: publishGeoJson, beginRequest } = useGeoJsonSourceDataBridge({
    mapRef,
    mapReady,
    styleVersion,
    visible: layerVisible,
  });
  const parsedVehicles = useMemo(() => toParsedVehicles(snapshot), [snapshot]);
  const filteredVehicles = useMemo(
    () =>
      parsedVehicles.filter((vehicle) =>
        vehicleMatchesFilters(vehicle, excludedProviders, excludedModes, excludedCodespaces),
      ),
    [excludedCodespaces, excludedModes, excludedProviders, parsedVehicles],
  );

  const cancelAnimation = useCallback((materialize = true) => {
    if (animationFrameRef.current != null) {
      window.cancelAnimationFrame(animationFrameRef.current);
      animationFrameRef.current = null;
    }
    const active = activeAnimationRef.current;
    activeAnimationRef.current = null;
    if (materialize && active?.hasRenderedFrame) {
      const materialized = active.targetVehicles.slice();
      for (const entry of active.animated) {
        materialized[entry.index] = materializeAnimatedVehicle(entry, active.lastEased);
      }
      renderVehiclesRef.current = materialized;
    }
  }, []);

  const commitRenderVehicles = useCallback((vehicles: ParsedVehicle[]) => {
    renderVehiclesRef.current = vehicles;
    setRenderVehicles(vehicles);
  }, []);

  const updateSourceData = useCallback(
    (vehicles: ParsedVehicle[]) => {
      const map = mapRef.current;
      if (!map) return;

      const previousFeatures = sourceFeaturesRef.current;
      // The layer descriptor already installs an empty collection.
      if (!vehicles.length && !previousFeatures.size) {
        lastPublishedVehiclesRef.current = vehicles;
        return;
      }
      const nextFeatures = buildFeatureMap(vehicles, features.current);
      const diff = previousFeatures.size
        ? buildSourceDiff(previousFeatures, nextFeatures)
        : undefined;
      sourceFeaturesRef.current = nextFeatures;
      lastPublishedVehiclesRef.current = vehicles;
      if (diff === null) return;
      publishGeoJson([{ sourceId: SOURCE_ID, data: buildGeoJson(nextFeatures), update: diff }]);
    },
    [mapRef, publishGeoJson],
  );

  const handleClick = useCallback(
    ({ features }: MapOverlayInteractionEvent) => {
      const feature = features[0];
      if (!feature) return;
      const map = mapRef.current;
      if (!map) return;

      const vehicleId = String(feature.properties?.id ?? "");
      const active = activeAnimationRef.current;
      let vehicle: ParsedVehicle | undefined;
      if (active?.hasRenderedFrame) {
        const animatedEntry = active.animatedById.get(vehicleId);
        vehicle = animatedEntry
          ? materializeAnimatedVehicle(animatedEntry, active.lastEased)
          : active.targetById.get(vehicleId);
      } else {
        vehicle = renderVehiclesRef.current.find((candidate) => candidate.id === vehicleId);
      }
      if (!vehicle) return;

      const coords = (feature.geometry as GeoJSON.Point).coordinates as [number, number];
      popupRef.current?.remove();
      popupVehicleIdRef.current = vehicleId;

      const container = document.createElement("div");
      const popup = new maplibregl.Popup({
        closeButton: true,
        maxWidth: "320px",
        className: "omx-popup",
        offset: 16,
      })
        .setLngLat(coords)
        .setDOMContent(container)
        .addTo(map);

      popup.on("close", () => {
        if (popupRef.current !== popup) return;
        popupVehicleIdRef.current = null;
        popupRef.current = null;
        setPopupContent(null);
        selectVehicle(null);
      });
      popupRef.current = popup;
      setPopupContent({ container, vehicle });
      selectVehicle(vehicleId);
    },
    [mapRef, selectVehicle],
  );

  useEffect(() => {
    if (!popupVehicleIdRef.current || !popupRef.current) return;

    const vehicle = renderVehicles.find((candidate) => candidate.id === popupVehicleIdRef.current);
    if (!vehicle) {
      popupRef.current.remove();
      popupVehicleIdRef.current = null;
      selectVehicle(null);
      return;
    }

    popupRef.current.setLngLat([vehicle.lng, vehicle.lat]);
    setPopupContent((held) => (held ? { ...held, vehicle } : null));
  }, [renderVehicles, selectVehicle]);

  useEffect(() => {
    cancelAnimation();

    if (!layerVisible) {
      commitRenderVehicles([]);
      return;
    }

    const previous = renderVehiclesRef.current;
    if (previous.length === 0 || filteredVehicles.length === 0) {
      commitRenderVehicles(filteredVehicles);
      return;
    }

    const previousById = new Map(previous.map((vehicle) => [vehicle.id, vehicle]));
    const shouldAnimate = filteredVehicles.some((vehicle) => {
      const prev = previousById.get(vehicle.id);
      return prev ? hasPositionChange(prev, vehicle) : false;
    });

    if (!shouldAnimate) {
      commitRenderVehicles(filteredVehicles);
      return;
    }

    // Prepare target features, pre-serialized contributor phases, and the subset
    // of vehicles that actually change during this transition once per snapshot.
    const animated: AnimatedVehicleEntry[] = [];
    const animatedById = new Map<string, AnimatedVehicleEntry>();
    const targetById = new Map<string, ParsedVehicle>();
    const frameFeatures = new Array<VehicleFeature>(filteredVehicles.length);

    for (let index = 0; index < filteredVehicles.length; index++) {
      const target = filteredVehicles[index];
      if (!target) continue;
      targetById.set(target.id, target);
      const targetFeature = getOrCreateFeature(target, features.current);
      frameFeatures[index] = targetFeature;
      const prev = previousById.get(target.id);
      if (!prev || TRANSITION_FIELDS.every((field) => prev[field] === target[field])) continue;

      const { initial, blended } = computeTransitionContributorPhases(prev, target);
      const initialProps = buildPhaseProperties(target, targetFeature.properties, initial);
      const blendedProps = buildPhaseProperties(target, targetFeature.properties, blended);
      const entry: AnimatedVehicleEntry = {
        index,
        id: target.id,
        previous: prev,
        target,
        targetFeature,
        initial,
        blended,
        initialProps,
        blendedProps,
        prevLng: target.lng,
        prevLat: target.lat,
        prevBearing: targetFeature.properties.bearing,
        prevSpeedKmh: targetFeature.properties.speedKmh,
        prevAttributions: targetFeature.properties._mapAttributions,
        prevFieldAttributions: targetFeature.properties._mapFieldAttributions,
      };
      animated.push(entry);
      animatedById.set(target.id, entry);
    }

    const anim: ActiveAnimation = {
      targetVehicles: filteredVehicles,
      animated,
      animatedById,
      targetById,
      frameFeatures,
      hasRenderedFrame: false,
      lastEased: 0,
      lastPopupPhase: null,
      lastPopupSpeedKmh: undefined,
      lastPopupVehicleId: null,
    };
    activeAnimationRef.current = anim;

    const start = performance.now();

    const syncPopup = (eased: number) => {
      const popupId = popupVehicleIdRef.current;
      if (!popupId || !popupRef.current) return;
      const animatedEntry = anim.animatedById.get(popupId);
      if (animatedEntry) {
        const lat = lerp(animatedEntry.previous.lat, animatedEntry.target.lat, eased);
        const lng = lerp(animatedEntry.previous.lng, animatedEntry.target.lng, eased);
        popupRef.current.setLngLat([lng, lat]);
        const speed = lerpMaybe(animatedEntry.previous.speed, animatedEntry.target.speed, eased);
        const speedKmh = speed != null ? Math.round(speed * 3.6) : animatedEntry.target.speedKmh;
        const phase: ContributorPhase =
          animatedEntry.initialProps === animatedEntry.blendedProps
            ? "target"
            : eased <= 0
              ? "initial"
              : "blended";
        if (
          anim.lastPopupVehicleId !== popupId ||
          anim.lastPopupPhase !== phase ||
          anim.lastPopupSpeedKmh !== speedKmh
        ) {
          anim.lastPopupVehicleId = popupId;
          anim.lastPopupPhase = phase;
          anim.lastPopupSpeedKmh = speedKmh;
          const vehicle = materializeAnimatedVehicle(animatedEntry, eased);
          setPopupContent((held) => (held ? { ...held, vehicle } : null));
        }
        return;
      }
      const staticVehicle = anim.targetById.get(popupId);
      if (!staticVehicle) {
        popupRef.current.remove();
        popupVehicleIdRef.current = null;
        selectVehicle(null);
        return;
      }
      if (anim.lastPopupVehicleId !== popupId) {
        anim.lastPopupVehicleId = popupId;
        anim.lastPopupPhase = "target";
        anim.lastPopupSpeedKmh = staticVehicle.speedKmh;
        popupRef.current.setLngLat([staticVehicle.lng, staticVehicle.lat]);
        setPopupContent((held) => (held ? { ...held, vehicle: staticVehicle } : null));
      }
    };

    const step = (now: number) => {
      if (activeAnimationRef.current !== anim) return;
      const progress = Math.min(Math.max(0, (now - start) / MOVE_ANIMATION_MS), 1);

      if (progress >= 1) {
        animationFrameRef.current = null;
        activeAnimationRef.current = null;
        if (anim.hasRenderedFrame && mapRef.current) {
          const updates: GeoJSONFeatureDiff[] = [];
          const sourceFeatures = sourceFeaturesRef.current;
          for (const entry of anim.animated) {
            const targetFeature = entry.targetFeature;
            const targetProps = targetFeature.properties;
            const [lng, lat] = targetFeature.geometry.coordinates;
            const moved = lng !== entry.prevLng || lat !== entry.prevLat;
            const changed: Array<{ key: string; value: unknown }> = [];
            if (targetProps.bearing !== entry.prevBearing) {
              changed.push({ key: "bearing", value: targetProps.bearing });
            }
            if (targetProps.speedKmh !== entry.prevSpeedKmh) {
              changed.push({ key: "speedKmh", value: targetProps.speedKmh });
            }
            if (targetProps._mapAttributions !== entry.prevAttributions) {
              changed.push({ key: "_mapAttributions", value: targetProps._mapAttributions });
            }
            let removeFieldAttr = false;
            if (targetProps._mapFieldAttributions !== entry.prevFieldAttributions) {
              if (targetProps._mapFieldAttributions !== undefined) {
                changed.push({
                  key: "_mapFieldAttributions",
                  value: targetProps._mapFieldAttributions,
                });
              } else {
                removeFieldAttr = true;
              }
            }
            anim.frameFeatures[entry.index] = targetFeature;
            sourceFeatures.set(entry.id, targetFeature);
            if (!moved && changed.length === 0 && !removeFieldAttr) continue;
            updates.push({
              id: entry.id,
              ...(moved ? { newGeometry: targetFeature.geometry } : {}),
              ...(changed.length > 0 ? { addOrUpdateProperties: changed } : {}),
              ...(removeFieldAttr ? { removeProperties: ["_mapFieldAttributions"] } : {}),
            });
          }
          lastPublishedVehiclesRef.current = filteredVehicles;
          if (updates.length > 0) {
            publishGeoJson([
              {
                sourceId: SOURCE_ID,
                data: { type: "FeatureCollection", features: anim.frameFeatures.slice() },
                update: { update: updates },
              },
            ]);
          }
        }
        commitRenderVehicles(filteredVehicles);
        return;
      }

      const eased = easeInOutCubic(progress);

      if (mapRef.current) {
        if (!anim.hasRenderedFrame) {
          for (const entry of anim.animated) {
            const lat = lerp(entry.previous.lat, entry.target.lat, eased);
            const lng = lerp(entry.previous.lng, entry.target.lng, eased);
            const bearing =
              interpolateBearing(entry.previous.bearing, entry.target.bearing, eased) ?? 0;
            const speed = lerpMaybe(entry.previous.speed, entry.target.speed, eased);
            const speedKmh = speed != null ? Math.round(speed * 3.6) : entry.target.speedKmh;
            const phaseProps = eased <= 0 ? entry.initialProps : entry.blendedProps;
            const feature: VehicleFeature = {
              id: entry.id,
              type: "Feature",
              geometry: { type: "Point", coordinates: [lng, lat] },
              properties: { ...phaseProps, bearing, speedKmh },
            };
            anim.frameFeatures[entry.index] = feature;
            entry.prevLng = lng;
            entry.prevLat = lat;
            entry.prevBearing = bearing;
            entry.prevSpeedKmh = speedKmh;
            entry.prevAttributions = phaseProps._mapAttributions;
            entry.prevFieldAttributions = phaseProps._mapFieldAttributions;
          }
          const previousFeatures = sourceFeaturesRef.current;
          const nextFeatures = new Map<string, VehicleFeature>();
          for (const feature of anim.frameFeatures) {
            nextFeatures.set(feature.id, feature);
          }
          const diff = previousFeatures.size
            ? buildSourceDiff(previousFeatures, nextFeatures)
            : undefined;
          sourceFeaturesRef.current = nextFeatures;
          lastPublishedVehiclesRef.current = null;
          if (diff !== null) {
            publishGeoJson([
              {
                sourceId: SOURCE_ID,
                data: { type: "FeatureCollection", features: anim.frameFeatures.slice() },
                update: diff,
              },
            ]);
          }
        } else {
          const updates: GeoJSONFeatureDiff[] = [];
          const sourceFeatures = sourceFeaturesRef.current;
          for (const entry of anim.animated) {
            const lat = lerp(entry.previous.lat, entry.target.lat, eased);
            const lng = lerp(entry.previous.lng, entry.target.lng, eased);
            const bearing =
              interpolateBearing(entry.previous.bearing, entry.target.bearing, eased) ?? 0;
            const speed = lerpMaybe(entry.previous.speed, entry.target.speed, eased);
            const speedKmh = speed != null ? Math.round(speed * 3.6) : entry.target.speedKmh;
            const phaseProps = eased <= 0 ? entry.initialProps : entry.blendedProps;
            const moved = lng !== entry.prevLng || lat !== entry.prevLat;
            const changed: Array<{ key: string; value: unknown }> = [];
            if (bearing !== entry.prevBearing) changed.push({ key: "bearing", value: bearing });
            if (speedKmh !== entry.prevSpeedKmh) changed.push({ key: "speedKmh", value: speedKmh });
            if (phaseProps._mapAttributions !== entry.prevAttributions) {
              changed.push({ key: "_mapAttributions", value: phaseProps._mapAttributions });
            }
            let removeFieldAttr = false;
            if (phaseProps._mapFieldAttributions !== entry.prevFieldAttributions) {
              if (phaseProps._mapFieldAttributions !== undefined) {
                changed.push({
                  key: "_mapFieldAttributions",
                  value: phaseProps._mapFieldAttributions,
                });
              } else {
                removeFieldAttr = true;
              }
            }
            if (!moved && changed.length === 0 && !removeFieldAttr) continue;
            const nextGeometry: GeoJSON.Point = { type: "Point", coordinates: [lng, lat] };
            const nextFeature: VehicleFeature = {
              id: entry.id,
              type: "Feature",
              geometry: nextGeometry,
              properties: { ...phaseProps, bearing, speedKmh },
            };
            anim.frameFeatures[entry.index] = nextFeature;
            sourceFeatures.set(entry.id, nextFeature);
            entry.prevLng = lng;
            entry.prevLat = lat;
            entry.prevBearing = bearing;
            entry.prevSpeedKmh = speedKmh;
            entry.prevAttributions = phaseProps._mapAttributions;
            entry.prevFieldAttributions = phaseProps._mapFieldAttributions;
            updates.push({
              id: entry.id,
              ...(moved ? { newGeometry: nextGeometry } : {}),
              ...(changed.length > 0 ? { addOrUpdateProperties: changed } : {}),
              ...(removeFieldAttr ? { removeProperties: ["_mapFieldAttributions"] } : {}),
            });
          }
          if (updates.length > 0) {
            publishGeoJson([
              {
                sourceId: SOURCE_ID,
                data: { type: "FeatureCollection", features: anim.frameFeatures.slice() },
                update: { update: updates },
              },
            ]);
          }
        }
      }

      anim.hasRenderedFrame = true;
      anim.lastEased = eased;
      syncPopup(eased);
      animationFrameRef.current = window.requestAnimationFrame(step);
    };

    animationFrameRef.current = window.requestAnimationFrame(step);

    return () => {
      cancelAnimation();
    };
  }, [
    cancelAnimation,
    commitRenderVehicles,
    filteredVehicles,
    layerVisible,
    mapRef,
    publishGeoJson,
    selectVehicle,
  ]);

  useMapLayerGroup(
    useMemo(
      () => (layerVisible ? liveTransitGroup(minFetchZoom, activeTripIds, dark) : null),
      [activeTripIds, dark, layerVisible, minFetchZoom],
    ),
  );

  useEffect(() => {
    if (!mapReady || layerVisible) return;
    cancelAnimation(false);
    popupRef.current?.remove();
    popupVehicleIdRef.current = null;
    sourceFeaturesRef.current = new Map();
    lastPublishedVehiclesRef.current = null;
    setSnapshot(null);
    commitRenderVehicles([]);
    selectVehicle(null);
    resetSnapshotMeta();
  }, [
    cancelAnimation,
    commitRenderVehicles,
    layerVisible,
    mapReady,
    resetSnapshotMeta,
    selectVehicle,
  ]);

  // Moving vehicles sit above the static stops and stations other overlays draw.
  useMapOverlayInteraction({
    id: "overlay-live-transit",
    layerIds: [ICON_LAYER],
    priority: 60,
    enabled: layerVisible,
    onClick: handleClick,
  });

  // A recreated source starts empty; the data bridge republishes the full
  // collection into it before any further diff, so the last published features
  // stay a valid base for the next incremental update.
  useEffect(() => {
    if (lastPublishedVehiclesRef.current === renderVehicles) return;
    updateSourceData(renderVehicles);
  }, [renderVehicles, updateSourceData]);

  useEffect(() => {
    const filters = collectFilterOptions(parsedVehicles);
    setAvailableFilters(filters);
    setVehicleCounts(parsedVehicles.length, filteredVehicles.length);
  }, [filteredVehicles.length, parsedVehicles, setAvailableFilters, setVehicleCounts]);

  const poll = useOverlayInForeground(layerVisible && mapReady);
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !poll) return;

    // Recheck retained observations before awaiting a possibly offline
    // refresh. A long pause must not animate from expired positions.
    setSnapshot((previous) => {
      if (!previous) return previous;
      const vehicles = previous.vehicles.filter((v) => isFreshVehicleObservation(v.updatedAt));
      return vehicles.length === previous.vehicles.length ? previous : { ...previous, vehicles };
    });
    let cancelRequest: (() => void) | undefined;
    const fetchSnapshot = async () => {
      const request = beginRequest();
      cancelRequest = request.cancel;

      if (map.getZoom() < minFetchZoom) {
        cancelAnimation(false);
        useLiveTransitStore.setState({ status: "zoom", lastUpdated: null });
        setLoading(false);
        setSnapshot({ vehicles: [], alerts: [] });
        commitRenderVehicles([]);
        return;
      }

      const bounds = map.getBounds();
      const url =
        `${env.apiUrl}/api/integrations/overlay-live-transit/snapshot` +
        `?south=${bounds.getSouth()}&west=${bounds.getWest()}` +
        `&north=${bounds.getNorth()}&east=${bounds.getEast()}`;

      setLoading(true);
      try {
        const res = await fetch(url, { signal: request.signal });
        if (!request.isCurrent()) return;
        if (!res.ok) {
          useLiveTransitStore.setState({ status: "unavailable" });
          return;
        }
        const data = (await res.json()) as LiveTransitSnapshot;
        if (!request.isCurrent()) return;
        setSnapshot(data);
        useLiveTransitStore.setState({ status: null });
        setLastUpdated(Date.now());
      } catch {
        if (request.isCurrent()) useLiveTransitStore.setState({ status: "unavailable" });
      } finally {
        if (request.isLatest()) setLoading(false);
      }
    };

    let moving: number | undefined;
    const refresh = () => {
      window.clearTimeout(moving);
      void fetchSnapshot();
    };
    const onMoveEnd = () => {
      window.clearTimeout(moving);
      moving = window.setTimeout(refresh, 250);
    };
    refresh();
    map.on("moveend", onMoveEnd);
    const timer = window.setInterval(refresh, POLL_MS);
    return () => {
      map.off("moveend", onMoveEnd);
      window.clearInterval(timer);
      window.clearTimeout(moving);
      cancelRequest?.();
    };
  }, [
    beginRequest,
    cancelAnimation,
    commitRenderVehicles,
    env.apiUrl,
    poll,
    mapRef,
    minFetchZoom,
    setLastUpdated,
    setLoading,
  ]);

  useEffect(() => {
    return () => {
      cancelAnimation(false);
    };
  }, [cancelAnimation]);

  return popupContent
    ? createPortal(<LiveTransitPopup vehicle={popupContent.vehicle} />, popupContent.container)
    : null;
}
