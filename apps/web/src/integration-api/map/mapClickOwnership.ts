import { useParkingStore } from "@openmapx/core";
import type { CanvasPoint } from "@openmapx/web-sdk";
import { clientLog } from "@/lib/clientLog";

/**
 * `marker`: a DOM marker took the click; see `bindMapMarkerActivation`.
 * `custom-content`: content drawn by a custom layer (3D models) is under the
 * pointer; see `registerCustomMapHitTester`.
 * `mode:<id>`: a mode registered with `registerMapClickMode` takes the click.
 */
type MapClickOwner =
  | "parking"
  | "measurement"
  | "travel-time"
  | "marker"
  | "custom-content"
  | `mode:${string}`;
type ModeOwner = Exclude<MapClickOwner, "parking" | "marker" | "custom-content" | `mode:${string}`>;

interface MapClickMode {
  isActive(): boolean;
  onPick(lngLat: [number, number]): void;
}

const MODE_OWNER_PREFIX = "mode:";

const modes = new Map<string, MapClickMode>();
/** Ids whose failure was logged since they were last registered. */
const loggedModeFailures = new Set<string>();

function reportModeFailure(id: string, error: unknown): void {
  if (loggedModeFailures.has(id)) return;
  loggedModeFailures.add(id);
  clientLog.error(`[map] click mode "${id}" failed; the map keeps handling clicks`, error);
}

/**
 * Lets an integration take the next map clicks while `isActive()` is true, for
 * example to pick a location. Register inside an effect and return the
 * remover, so an unmounted, crashed or disabled integration releases the map.
 * Modes are asked by the rank `configureMapClickModeOrder` gives their ids,
 * then in the order their ids were first registered. Registering an id again
 * replaces its mode in place, so an effect that re-runs keeps its priority,
 * and the earlier remover then does nothing.
 */
export function registerMapClickMode(id: string, mode: MapClickMode): () => void {
  modes.set(id, mode);
  loggedModeFailures.delete(id);
  return () => {
    if (modes.get(id) === mode) modes.delete(id);
  };
}

let modeRank: (id: string) => number = () => 0;

/**
 * The extension runtime ranks installed integrations' modes by registry
 * position, so which mode wins does not depend on which bundle loaded first.
 */
export function configureMapClickModeOrder(rank: (id: string) => number): void {
  modeRank = rank;
}

function activeModeOwner(): MapClickOwner | null {
  // The sort is stable, so modes of equal rank keep their registration order.
  const ordered = [...modes].sort(([a], [b]) => modeRank(a) - modeRank(b));
  for (const [id, mode] of ordered) {
    try {
      if (mode.isActive()) return `${MODE_OWNER_PREFIX}${id}`;
    } catch (error) {
      // A failing mode is inactive; it must not break the map's click handling.
      reportModeFailure(id, error);
    }
  }
  return null;
}

const customHitTesters = new WeakMap<object, Map<string, (point: CanvasPoint) => boolean>>();

/**
 * Custom layers are invisible to `queryRenderedFeatures`, and the map's own
 * click handlers may run before a lazily loaded layer's. A layer registers a
 * tester here; when it reports a hit, the click is owned by `custom-content`
 * from the first moment any handler asks, so pins and POI cards stay away.
 */
export function registerCustomMapHitTester(
  map: object,
  id: string,
  hit: (point: CanvasPoint) => boolean,
): () => void {
  let testers = customHitTesters.get(map);
  if (!testers) {
    testers = new Map();
    customHitTesters.set(map, testers);
  }
  testers.set(id, hit);
  return () => {
    if (customHitTesters.get(map)?.get(id) === hit) customHitTesters.get(map)?.delete(id);
  };
}

function hitsCustomContent(event: object): boolean {
  const target = "target" in event ? event.target : undefined;
  const point = "point" in event ? (event.point as CanvasPoint | undefined) : undefined;
  if (!target || typeof target !== "object" || !point) return false;
  for (const hit of customHitTesters.get(target)?.values() ?? []) {
    try {
      if (hit(point)) return true;
    } catch {
      // A failing tester must not break the map's click handling.
    }
  }
  return false;
}
interface Ownership {
  owner: MapClickOwner | null;
  claimed: boolean;
}

const ownership = new WeakMap<object, Ownership>();
let readToolOwner: () => ModeOwner | null = () => null;

/** The map shell supplies integration state; this API stays independent of it. */
export function configureMapClickOwnership(resolver: () => ModeOwner | null): void {
  readToolOwner = resolver;
}

function getOwnership(event: object): Ownership {
  // Global/delegated MapLibre events and native marker callbacks share the
  // original DOM event, even when a listener receives a different wrapper.
  const originalEvent = "originalEvent" in event ? event.originalEvent : undefined;
  const key = originalEvent && typeof originalEvent === "object" ? originalEvent : event;
  const existing = ownership.get(key);
  if (existing) return existing;

  let owner: MapClickOwner | null = useParkingStore.getState().picking
    ? "parking"
    : readToolOwner();
  if (!owner) owner = activeModeOwner();
  if (!owner && hitsCustomContent(event)) owner = "custom-content";
  const captured = { owner, claimed: owner === "custom-content" };
  ownership.set(key, captured);
  return captured;
}

/** Freeze ownership before any listener can capture a point and clear its mode. */
export function getMapClickOwner(event: object): MapClickOwner | null {
  return getOwnership(event).owner;
}

/** Only the owning picker/tool may mutate coordinates, once per physical click. */
export function claimMapClick(event: object, owner: MapClickOwner): boolean {
  const captured = getOwnership(event);
  if (captured.owner !== owner || captured.claimed) return false;
  captured.claimed = true;
  return true;
}

/**
 * Hands the click to the registered mode that owns it, once per physical
 * click. False when no mode owns it, it was already claimed, or the mode was
 * removed since ownership was frozen.
 */
export function pickRegisteredMode(event: object, lngLat: [number, number]): boolean {
  const captured = getOwnership(event);
  const { owner } = captured;
  if (!owner?.startsWith(MODE_OWNER_PREFIX) || captured.claimed) return false;
  const id = owner.slice(MODE_OWNER_PREFIX.length);
  const mode = modes.get(id);
  if (!mode) return false;
  captured.claimed = true;
  try {
    mode.onPick(lngLat);
  } catch (error) {
    reportModeFailure(id, error);
  }
  return true;
}

/**
 * A DOM marker takes a click no picker or tool owns. Every map click handler
 * then sees an owner and leaves the click alone, while listeners outside the
 * map (click-away dismissal) still receive it.
 */
export function claimMapClickForMarker(event: object): boolean {
  const captured = getOwnership(event);
  if (captured.owner) return false;
  captured.owner = "marker";
  captured.claimed = true;
  return true;
}
