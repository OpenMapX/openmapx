"use client";

import { useMapStore, useNavigationStore, usePlaceStore, useSettingsStore } from "@openmapx/core";
import { NavIncidentContext } from "@openmapx/integration-framework/react";
import type {
  DeviceCapabilities,
  ForegroundLocationResult,
  IncidentAlert,
  LngLat,
  MapView,
  NavigationProgress,
  SelectedPlace,
  Units,
  VoiceInput,
  WebIntegrationModule,
} from "@openmapx/web-sdk";
import { useCallback, useContext, useEffect, useMemo, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import { INTERACTIVE_LAYER_IDS } from "@/integration-api/map/interactiveLayers";
import { useMap } from "@/integration-api/map/MapContext";
import type { MapLayerGroup } from "@/integration-api/map/mapLayerGroup";
import { useMapLayerGroup as useHostMapLayerGroup } from "@/integration-api/map/useMapLayerGroup";
import { useEnv } from "@/integration-api/runtime/EnvProvider";
import { useForegroundLocation } from "@/lib/mobile/useForegroundLocation";
import { useMobileRuntime } from "@/lib/mobile/useMobileRuntime";
import { useNativeVoiceInput } from "@/lib/mobile/useNativeVoiceInput";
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
 * The host's layer-group hook with the integration's id prefix enforced: a
 * group with an unprefixed source, layer or image id draws nothing and is
 * reported, and every other layer keeps drawing.
 *
 * The host hook leaves images on the map when a group goes, because built-in
 * groups share image ids. An installed integration's images carry its own
 * prefix, so they are removed with the group: otherwise an updated bundle,
 * finding the id taken, would never run its own loader.
 */
export function useMapLayerGroup(group: MapLayerGroup | null): void {
  const { prefix } = useMapIds();
  const { mapRef } = useMap();
  const validate = useCallback(
    (desired: MapLayerGroup) => assertGroupUsesPrefix(desired, prefix),
    [prefix],
  );
  useHostMapLayerGroup(group, validate);

  const imageIds = useRef(new Set<string>());
  useEffect(() => {
    for (const id of Object.keys(group?.images ?? {})) {
      if (id.startsWith(prefix)) imageIds.current.add(id);
    }
  });
  // Declared after the host hook, so its layers are gone before their images.
  useEffect(() => {
    const ids = imageIds.current;
    return () => {
      const map = mapRef.current;
      if (map) {
        for (const id of ids) if (map.hasImage(id)) map.removeImage(id);
      }
      ids.clear();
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

/** Layers whose ids were already interactive stay so when the registration is removed. */
export function registerInteractiveLayers(ids: readonly string[]): () => void {
  const added = ids.filter((id) => !INTERACTIVE_LAYER_IDS.has(id));
  for (const id of added) INTERACTIVE_LAYER_IDS.add(id);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    for (const id of added) INTERACTIVE_LAYER_IDS.delete(id);
  };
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

export function useNavIncidents(): { incidents: IncidentAlert[] } {
  const resource = useContext(NavIncidentContext);
  const incidents = resource?.incidents;
  return useMemo(() => (incidents ? { incidents } : NO_INCIDENTS), [incidents]);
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
