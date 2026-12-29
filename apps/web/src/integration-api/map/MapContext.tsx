"use client";

import type { LngLat } from "@openmapx/core";
import type { FitBoundsOptions, MapContextValue as PublicMapContextValue } from "@openmapx/web-sdk";
import type * as maplibregl from "maplibre-gl";
import { createContext, useCallback, useContext, useMemo, useRef, useState } from "react";
import {
  DEFAULT_INNER_PADDING,
  type InnerPadding,
  issueCameraRequest,
  type MapBounds,
  type MarkerClearance,
  toInsets,
} from "@/lib/cameraFraming";
import { getCameraPaddingTarget } from "@/lib/cameraPadding";
import { prefersReducedMotion } from "@/lib/reducedMotion";

export type { FitBoundsOptions, PublicMapContextValue };

type HostFitBoundsOptions = FitBoundsOptions & { markerClearance?: MarkerClearance };

/**
 * The map context, with the lifecycle notifications only the host's map
 * canvas sends. Installed code gets `PublicMapContextValue`, without them.
 */
export interface MapContextValue extends PublicMapContextValue {
  fitBounds: (bounds: MapBounds, padding?: InnerPadding, options?: HostFitBoundsOptions) => void;
  notifyMapReady: () => void;
  notifyStyleReload: () => void;
}

const FLY_MS = 1500;
const FIT_MS = 1000;
/** Zoom of a flight asked for before the map was there, when the caller names none. */
const FIRST_ZOOM = 15;

const MapContext = createContext<MapContextValue | null>(null);

export function MapProvider({ children }: { children: React.ReactNode }) {
  const mapRef = useRef<maplibregl.Map | null>(null);
  const [mapReady, setMapReady] = useState(false);
  const [styleVersion, setStyleVersion] = useState(0);
  /** The last camera move asked for before there was a map. */
  const pendingMove = useRef<((map: maplibregl.Map) => void) | null>(null);

  const notifyMapReady = useCallback(() => {
    if (mapRef.current) {
      pendingMove.current?.(mapRef.current);
      pendingMove.current = null;
    }
    setMapReady(true);
  }, []);

  const notifyStyleReload = useCallback(() => {
    setStyleVersion((v) => v + 1);
  }, []);

  /** Moves the camera now, or as soon as there is a map and then without animation. */
  const moveCamera = useCallback((move: (map: maplibregl.Map, instant: boolean) => void) => {
    const map = mapRef.current;
    if (map) move(map, prefersReducedMotion());
    else pendingMove.current = (readyMap) => move(readyMap, true);
  }, []);

  const flyTo = useCallback(
    (center: LngLat, zoom?: number, motion?: { duration?: number }) => {
      const targetZoom = zoom ?? (mapRef.current ? undefined : FIRST_ZOOM);
      moveCamera((map, instant) =>
        issueCameraRequest(map, {
          kind: "flyTo",
          center,
          zoom: targetZoom,
          duration: instant ? 0 : (motion?.duration ?? FLY_MS),
          startedAt: performance.now(),
          padding: getCameraPaddingTarget(map),
        }),
      );
    },
    [moveCamera],
  );

  const fitBounds = useCallback(
    (bounds: MapBounds, padding?: InnerPadding, options?: HostFitBoundsOptions) =>
      moveCamera((map, instant) =>
        issueCameraRequest(map, {
          kind: "fitBounds",
          bounds,
          inner: toInsets(padding, DEFAULT_INNER_PADDING),
          markerClearance: options?.markerClearance,
          maxZoom: options?.maxZoom,
          bearing: options?.bearing,
          pitch: options?.pitch,
          duration: instant ? 0 : (options?.duration ?? FIT_MS),
          startedAt: performance.now(),
          padding: getCameraPaddingTarget(map),
        }),
      ),
    [moveCamera],
  );

  const zoomIn = useCallback(() => {
    mapRef.current?.zoomIn({ duration: prefersReducedMotion() ? 0 : 200 }, { programmatic: true });
  }, []);

  const zoomOut = useCallback(() => {
    mapRef.current?.zoomOut({ duration: prefersReducedMotion() ? 0 : 200 }, { programmatic: true });
  }, []);

  const resetBearing = useCallback(() => {
    mapRef.current?.easeTo(
      { bearing: 0, pitch: 0, duration: prefersReducedMotion() ? 0 : 300 },
      { programmatic: true },
    );
  }, []);

  const value = useMemo<MapContextValue>(
    () => ({
      mapRef,
      mapReady,
      styleVersion,
      notifyMapReady,
      notifyStyleReload,
      flyTo,
      fitBounds,
      zoomIn,
      zoomOut,
      resetBearing,
    }),
    [
      mapReady,
      styleVersion,
      notifyMapReady,
      notifyStyleReload,
      flyTo,
      fitBounds,
      zoomIn,
      zoomOut,
      resetBearing,
    ],
  );

  return <MapContext.Provider value={value}>{children}</MapContext.Provider>;
}

export function useMap(): MapContextValue {
  const ctx = useContext(MapContext);
  if (!ctx) throw new Error("useMap must be used within <MapProvider>");
  return ctx;
}

/** Returns the map context if available, or `null` outside `<MapProvider>`. */
export function useMapOptional(): MapContextValue | null {
  return useContext(MapContext);
}

export type { InnerPadding, MapBounds };
