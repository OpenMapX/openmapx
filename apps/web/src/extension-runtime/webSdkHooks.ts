"use client";

import {
  incidentAt,
  isLiveNavigationStatus,
  useMapStore,
  useNavigationStore,
  usePlaceStore,
  useSettingsStore,
} from "@openmapx/core";
import type {
  DeviceCapabilities,
  ForegroundLocationResult,
  IncidentAlert,
  LngLat,
  MapContextValue,
  MapView,
  NavigationProgress,
  SelectedPlace,
  Units,
  VoiceInput,
  WebIntegrationModule,
} from "@openmapx/web-sdk";
import type * as maplibregl from "maplibre-gl";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { useShallow } from "zustand/react/shallow";

import { useMap } from "@/integration-api/map/MapContext";
import type { MapLayerGroup } from "@/integration-api/map/mapLayerGroup";
import { useMapLayerGroup as useHostMapLayerGroup } from "@/integration-api/map/useMapLayerGroup";
import { useEnv } from "@/integration-api/runtime/EnvProvider";
import { useForegroundLocation } from "@/lib/mobile/useForegroundLocation";
import { useMobileRuntime } from "@/lib/mobile/useMobileRuntime";
import { useNativeVoiceInput } from "@/lib/mobile/useNativeVoiceInput";
import { useRouteIncidents } from "@/lib/navigation/useRouteIncidents";
import { hasCapability } from "@/lib/platformCapabilities";
import { useWakeLock as useBrowserWakeLock } from "@/lib/useWakeLock";
import { assertGroupUsesPrefix, createMapIds, type MapIds } from "./mapIds";
import { useIntegrationSlot } from "./slotContext";

export function defineWebIntegration<T extends WebIntegrationModule>(module: T): T {
  return module;
}

export function useIntegrationId(): string {
  return useIntegrationSlot().integrationId;
}

export function useMapIds(): MapIds {
  const integrationId = useIntegrationId();
  return useMemo(() => createMapIds(integrationId), [integrationId]);
}

/**
 * How many mounted SDK layer groups name each prefixed image, per map. Groups
 * of one integration often share an icon, so an image goes with the last
 * group that names it.
 */
const imageHolders = new WeakMap<maplibregl.Map, Map<string, number>>();

function holdImage(map: maplibregl.Map, id: string): void {
  let holders = imageHolders.get(map);
  if (!holders) {
    holders = new Map();
    imageHolders.set(map, holders);
  }
  holders.set(id, (holders.get(id) ?? 0) + 1);
}

function releaseImage(map: maplibregl.Map, id: string): void {
  const holders = imageHolders.get(map);
  const remaining = (holders?.get(id) ?? 1) - 1;
  if (remaining > 0) {
    holders?.set(id, remaining);
    return;
  }
  holders?.delete(id);
  if (map.hasImage(id)) map.removeImage(id);
}

/**
 * The map a loader receives. Its `addImage` does nothing once the group is
 * gone, so an old bundle's loader that finishes late cannot put its image
 * back, and nothing for an id that is already there, which another group of
 * the integration loaded first.
 */
function guardedLoaderMap(map: maplibregl.Map, isLive: () => boolean): maplibregl.Map {
  return new Proxy(map, {
    get(target, property) {
      if (property === "addImage") {
        return (id: string, ...rest: unknown[]) => {
          if (!isLive() || target.hasImage(id)) return target;
          return (target.addImage as (id: string, ...rest: unknown[]) => unknown)(id, ...rest);
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * The host's layer-group hook with the integration's id prefix enforced: a
 * group with an unprefixed source, layer or image id draws nothing and is
 * reported, and every other layer keeps drawing.
 *
 * The host hook leaves images on the map when a group goes, because built-in
 * groups share image ids. An installed integration's images carry its own
 * prefix, so they are removed once no mounted group of it names them:
 * otherwise an updated bundle, finding the id taken, would never run its own
 * loader.
 */
export function useMapLayerGroup(group: MapLayerGroup | null): void {
  const { prefix } = useMapIds();
  const { mapRef } = useMap();
  const validate = useCallback(
    (desired: MapLayerGroup) => assertGroupUsesPrefix(desired, prefix),
    [prefix],
  );

  // A removed id can be requested again before its previous loader finishes.
  const generations = useRef(new Map<string, symbol>());
  const loaders = group?.images;
  const guarded = useMemo(() => {
    if (!loaders) return undefined;
    return Object.fromEntries(
      Object.entries(loaders).map(([id, load]) => [
        id,
        (map: maplibregl.Map) => {
          const generation = Symbol(id);
          generations.current.set(id, generation);
          load(
            guardedLoaderMap(
              map,
              () => mapRef.current === map && generations.current.get(id) === generation,
            ),
          );
        },
      ]),
    );
  }, [loaders, mapRef]);
  useHostMapLayerGroup(group && guarded ? { ...group, images: guarded } : group, validate);

  // The ids this group holds, and the map it holds them on. A replaced map
  // took its images with it, so its holds are dropped rather than released.
  const held = useRef<{ map: maplibregl.Map | null; ids: Set<string> }>({
    map: null,
    ids: new Set(),
  });
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (held.current.map !== map) held.current = { map, ids: new Set() };
    for (const id of held.current.ids) {
      if (id.startsWith(prefix) && Object.hasOwn(loaders ?? {}, id)) continue;
      generations.current.delete(id);
      held.current.ids.delete(id);
      releaseImage(map, id);
    }
    for (const id of Object.keys(loaders ?? {})) {
      if (!id.startsWith(prefix) || held.current.ids.has(id)) continue;
      held.current.ids.add(id);
      holdImage(map, id);
    }
  });
  // Declared after the host hook, so its layers are gone before their images.
  useEffect(() => {
    return () => {
      generations.current.clear();
      const { map, ids } = held.current;
      held.current = { map: null, ids: new Set() };
      if (map && map === mapRef.current) for (const id of ids) releaseImage(map, id);
    };
  }, [mapRef]);
}

export function useApiBase(): string {
  return useEnv().apiUrl.replace(/\/$/, "");
}

export function useAssetUrl(): (path: string) => string {
  const { integrationId, filesBase } = useIntegrationSlot();
  return useCallback(
    (path: string) => {
      if (filesBase === null) {
        throw new Error(`Integration ${integrationId} ships no files under assets/`);
      }
      return `${filesBase}/assets/${path}`;
    },
    [integrationId, filesBase],
  );
}

export function useIntegrationFetch(): (path: string, init?: RequestInit) => Promise<Response> {
  const { integrationId } = useIntegrationSlot();
  const apiBase = useApiBase();
  return useCallback(
    (path: string, init?: RequestInit) => {
      if (!path.startsWith("/")) {
        return Promise.reject(new TypeError(`Integration API paths start with "/": ${path}`));
      }
      return fetch(`${apiBase}/api/integrations/${encodeURIComponent(integrationId)}${path}`, {
        credentials: "include",
        ...init,
      });
    },
    [apiBase, integrationId],
  );
}

// The settings hold one unit system; temperature and wind follow it the way
// the built-in weather providers convert them.
export function useUnits(): Units {
  const unitSystem = useSettingsStore((s) => s.units);
  return useMemo(
    () =>
      unitSystem === "imperial"
        ? { unitSystem, temperatureUnit: "fahrenheit", windSpeedUnit: "mph" }
        : { unitSystem, temperatureUnit: "celsius", windSpeedUnit: "kmh" },
    [unitSystem],
  );
}

/** The map context without the lifecycle notifications only the host's map canvas sends. */
export function useInstalledMap(): MapContextValue {
  const { mapRef, mapReady, styleVersion, flyTo, fitBounds, zoomIn, zoomOut, resetBearing } =
    useMap();
  return useMemo(
    () => ({ mapRef, mapReady, styleVersion, flyTo, fitBounds, zoomIn, zoomOut, resetBearing }),
    [mapRef, mapReady, styleVersion, flyTo, fitBounds, zoomIn, zoomOut, resetBearing],
  );
}

export function useMapView(): MapView {
  return useMapStore(
    useShallow((s) => ({ center: s.center, zoom: s.zoom, bearing: s.bearing, pitch: s.pitch })),
  );
}

export function useUserLocation(): LngLat | null {
  return useMapStore((s) => s.userLocation);
}

export function useSelectedPlace(): SelectedPlace | null {
  return usePlaceStore((s) => s.selectedPlace);
}

export function useNavigationActive(): boolean {
  return useNavigationStore((s) => s.status !== "idle");
}

export function useNavigationProgress(): NavigationProgress | null {
  const progress = useNavigationStore(
    useShallow((s) =>
      s.status === "idle" || !s.progress
        ? null
        : { alongMeters: s.progress.alongMeters, speedMps: s.progress.speedMps },
    ),
  );
  return progress;
}

const NO_INCIDENTS: { incidents: IncidentAlert[] } = { incidents: [] };
/** Incidents further ahead than this are not reported yet. */
const INCIDENT_LOOKAHEAD_M = 25_000;

export function useNavIncidents(): { incidents: IncidentAlert[] } {
  const live = useNavigationStore(
    (s) => s.kind === "ground" && isLiveNavigationStatus(s.status) && s.connectivity === "online",
  );
  const held = useRouteIncidents();
  const known = live ? held : undefined;
  const along = useNavigationStore((s) => (known ? (s.progress?.alongMeters ?? 0) : 0));
  return useMemo(() => {
    const nowMs = Date.now();
    const incidents = known?.flatMap((incident) => {
      const ahead = incident.alongMeters - along;
      return ahead > 0 && ahead <= INCIDENT_LOOKAHEAD_M ? (incidentAt(incident, nowMs) ?? []) : [];
    });
    return incidents?.length ? { incidents } : NO_INCIDENTS;
  }, [known, along]);
}

export function useDeviceCapabilities(): DeviceCapabilities {
  const { isInstalledShell, features } = useMobileRuntime();
  return useMemo(() => {
    const page = typeof window !== "undefined" && typeof navigator !== "undefined";
    return {
      shell: isInstalledShell,
      pageGeolocation: features.browserGeolocationWatch && hasCapability("geolocation"),
      pageMicrophone:
        features.microphone && page && typeof navigator.mediaDevices?.getUserMedia === "function",
      pageNotifications: features.browserNotifications && page && "Notification" in window,
      pageWakeLock: features.browserWakeLock && hasCapability("wakeLock"),
    };
  }, [isInstalledShell, features]);
}

export function useCurrentLocation(): (options?: {
  highAccuracy?: boolean;
}) => Promise<ForegroundLocationResult> {
  const locate = useForegroundLocation();
  return useCallback(
    (options?: { highAccuracy?: boolean }) =>
      locate(
        options?.highAccuracy === undefined
          ? {}
          : { accuracy: options.highAccuracy ? "precise" : "balanced" },
      ),
    [locate],
  );
}

export function useVoiceInput(): VoiceInput | null {
  return useNativeVoiceInput();
}

export function useWakeLock(active: boolean): void {
  const { features } = useMobileRuntime();
  useBrowserWakeLock(active && features.browserWakeLock);
}
