import type {
  MapOverlayInteractionEvent,
  MapOverlayInteractionRegistration,
} from "@openmapx/web-sdk";
import type {
  MapGeoJSONFeature,
  Map as MaplibreMap,
  MapMouseEvent,
  PointLike,
  Popup,
} from "maplibre-gl";
import { retainInteractiveLayers } from "@/integration-api/map/interactiveLayers";
import { getMapClickOwner } from "@/integration-api/map/mapClickOwnership";
import { type AnimationFrameCoalescer, createAnimationFrameCoalescer } from "@/lib/timers";

export type { MapOverlayInteractionEvent, MapOverlayInteractionRegistration };

/** A built-in layer may know that a worker still reports a superseded feature. */
export interface RenderedHitFilter {
  acceptFeature?: (feature: MapGeoJSONFeature) => boolean;
}

interface RegistrationRecord extends MapOverlayInteractionRegistration, RenderedHitFilter {
  order: number;
  releaseLayers?: () => void;
}

interface MapInteractionState {
  registrations: Map<string, RegistrationRecord>;
  sortedRegistrations: RegistrationRecord[];
  sortedClickRegistrations: RegistrationRecord[];
  hoverRegistrations: RegistrationRecord[];
  nextOrder: number;
  /** Whether the pointer cursor on the map is the one this arbiter set. */
  ownsCursor: boolean;
  /** Whether a hover pass has run since the last clear (drag / mouseout). */
  hoverActive: boolean;
  moveCoalescer: AnimationFrameCoalescer<MapMouseEvent>;
  onClick: (event: MapMouseEvent) => void;
  onMouseMove: (event: MapMouseEvent) => void;
  onMouseLeave: (event?: MapMouseEvent) => void;
}

const mapStates = new WeakMap<MaplibreMap, MapInteractionState>();
const activePopups = new WeakMap<MaplibreMap, Popup>();

function rebuildRegistrationCache(state: MapInteractionState): void {
  const sorted = [...state.registrations.values()].sort(
    (a, b) => b.priority - a.priority || a.order - b.order,
  );
  state.sortedRegistrations = sorted;
  state.sortedClickRegistrations = sorted.filter((registration) => Boolean(registration.onClick));
  state.hoverRegistrations = sorted.filter((registration) => Boolean(registration.onHover));
}

function existingLayerIds(map: MaplibreMap, layerIds: readonly string[]): string[] {
  return layerIds.filter((id) => {
    try {
      return !!map.getLayer(id);
    } catch {
      // A style can be replaced between getLayer and queryRenderedFeatures.
      return false;
    }
  });
}

/** The features an overlay has under the pointer, or null when it has none. */
function hitForRegistration(
  map: MaplibreMap,
  registration: RegistrationRecord,
  event: MapMouseEvent,
): MapGeoJSONFeature[] | null {
  if (registration.hitTest) return registration.hitTest(event.point) ? [] : null;
  const layers = existingLayerIds(map, registration.layerIds);
  if (layers.length === 0) return null;
  try {
    const features = map.queryRenderedFeatures(event.point, { layers }) as MapGeoJSONFeature[];
    const hits = registration.acceptFeature
      ? features.filter(registration.acceptFeature)
      : features;
    return hits.length > 0 ? hits : null;
  } catch {
    // The style may have been torn down during a style swap. A missed hover or
    // click is safer than breaking the map event pipeline in that frame.
    return null;
  }
}

/** Basemap and route handlers must ignore the same stale hits as the overlay. */
export function hasInteractiveHit(map: MaplibreMap, point: PointLike, layers: string[]): boolean {
  if (!layers.length) return false;
  const registrations = mapStates.get(map)?.sortedClickRegistrations;
  return map.queryRenderedFeatures(point, { layers }).some((feature) => {
    let owned = false;
    for (const registration of registrations ?? []) {
      if (!registration.layerIds.includes(feature.layer?.id)) continue;
      if (!registration.acceptFeature || registration.acceptFeature(feature)) return true;
      owned = true;
    }
    // Host layers with their own click handlers have no overlay registration.
    return !owned;
  });
}

function winningHit(
  map: MaplibreMap,
  state: MapInteractionState,
  event: MapMouseEvent,
  clicksOnly = false,
): { registration: RegistrationRecord; features: MapGeoJSONFeature[] } | null {
  const registrations = clicksOnly ? state.sortedClickRegistrations : state.sortedRegistrations;
  for (const registration of registrations) {
    const features = hitForRegistration(map, registration, event);
    if (features) return { registration, features };
  }
  return null;
}

function reportHover(
  state: MapInteractionState,
  hit: { registration: RegistrationRecord; features: MapGeoJSONFeature[] } | null,
  event?: MapMouseEvent,
): void {
  for (const registration of state.hoverRegistrations) {
    if (state.registrations.get(registration.id) !== registration) continue;
    registration.onHover?.(registration === hit?.registration ? hit.features : null, event);
  }
}

/**
 * Show the pointer over an overlay hit, and take back only a pointer this
 * arbiter set: basemap POIs and the route line keep their own cursor.
 */
function showPointer(map: MaplibreMap, state: MapInteractionState, pointer: boolean): void {
  if (!pointer && !state.ownsCursor) return;
  state.ownsCursor = pointer;
  const style = map.getCanvasContainer().style;
  const cursor = pointer ? "pointer" : "";
  if (style.cursor !== cursor) style.cursor = cursor;
}

function createMapState(map: MaplibreMap): MapInteractionState {
  const state = {} as MapInteractionState;
  state.registrations = new Map();
  state.sortedRegistrations = [];
  state.sortedClickRegistrations = [];
  state.hoverRegistrations = [];
  state.nextOrder = 0;
  state.ownsCursor = false;
  state.hoverActive = false;

  const processMouseMove = (event: MapMouseEvent) => {
    state.hoverActive = true;
    const hit = winningHit(map, state, event);
    showPointer(map, state, hit !== null);
    reportHover(state, hit, event);
  };
  state.moveCoalescer = createAnimationFrameCoalescer(processMouseMove);

  state.onClick = (event) => {
    if (getMapClickOwner(event)) return;
    const hit = winningHit(map, state, event, true);
    hit?.registration.onClick?.({ event, features: hit.features });
  };
  state.onMouseMove = (event) => {
    // A held button means the user is dragging/rotating the map; skip
    // per-pointer hit-testing and clear any active hover once.
    if (event.originalEvent?.buttons) {
      state.moveCoalescer.cancel();
      if (state.ownsCursor || state.hoverActive) {
        showPointer(map, state, false);
        state.hoverActive = false;
        reportHover(state, null);
      }
      return;
    }
    state.moveCoalescer.schedule(event);
  };
  state.onMouseLeave = (event) => {
    // Moving onto a DOM marker or popup inside the map also fires mouseout, but
    // the pointer is still over the map and the next move reports it again.
    const entered = (event?.originalEvent as MouseEvent | undefined)?.relatedTarget;
    if (entered && map.getCanvasContainer().contains(entered as Node)) return;
    state.moveCoalescer.cancel();
    showPointer(map, state, false);
    state.hoverActive = false;
    reportHover(state, null);
  };

  map.on("click", state.onClick);
  map.on("mousemove", state.onMouseMove);
  map.on("mouseout", state.onMouseLeave);
  mapStates.set(map, state);
  return state;
}

/**
 * Register one overlay's hit-test ownership on a map. All registrations on a
 * map share one click and one hover pipeline, so overlapping overlays cannot
 * replace each other's popup or cursor state.
 */
export function registerMapOverlayInteraction(
  map: MaplibreMap,
  registration: MapOverlayInteractionRegistration & RenderedHitFilter,
): () => void {
  const state = mapStates.get(map) ?? createMapState(map);
  const record: RegistrationRecord = { ...registration, order: state.nextOrder++ };
  if (registration.onClick) record.releaseLayers = retainInteractiveLayers(registration.layerIds);
  state.registrations.get(registration.id)?.releaseLayers?.();
  state.registrations.set(registration.id, record);
  rebuildRegistrationCache(state);

  let active = true;
  return () => {
    if (!active) return;
    active = false;
    if (state.registrations.get(registration.id) !== record) return;
    state.registrations.delete(registration.id);
    record.releaseLayers?.();
    rebuildRegistrationCache(state);
    if (state.registrations.size > 0) return;

    state.moveCoalescer.cancel();
    map.off("click", state.onClick);
    map.off("mousemove", state.onMouseMove);
    map.off("mouseout", state.onMouseLeave);
    showPointer(map, state, false);
    state.hoverActive = false;
    mapStates.delete(map);
  };
}

/** Replace the one popup owned by overlay interactions on this map. */
export function replaceMapOverlayPopup(map: MaplibreMap, popup: Popup): void {
  const previous = activePopups.get(map);
  if (previous && previous !== popup) previous.remove();
  activePopups.set(map, popup);
  popup.addTo(map);
}

/** Remove a popup only if it is still the current popup for this map. */
export function removeMapOverlayPopup(map: MaplibreMap, popup: Popup): void {
  if (activePopups.get(map) !== popup) return;
  activePopups.delete(map);
  popup.remove();
}
