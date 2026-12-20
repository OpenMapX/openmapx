"use client";

import type * as maplibregl from "maplibre-gl";
import { type DependencyList, type EffectCallback, useEffect, useEffectEvent, useRef } from "react";
import type { PublicMapContextValue } from "@/integration-api/map/MapContext";

export type MapStyleTarget = Pick<PublicMapContextValue, "mapRef" | "mapReady" | "styleVersion">;

export interface UseMapStyleEffectOptions {
  /**
   * Additional dependencies that tear down and re-run the effect when any
   * element changes (compared with `Object.is`, matching React's `useEffect`).
   */
  deps?: DependencyList;
  /**
   * When `false`, skips running the effect and runs any active cleanup.
   * Defaults to `true`.
   */
  enabled?: boolean;
}

const EMPTY_DEPS: DependencyList = [];

function depsEqual(a: DependencyList, b: DependencyList): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!Object.is(a[i], b[i])) return false;
  }
  return true;
}

/**
 * Run a MapLibre effect once the map is ready and re-run it whenever
 * `styleVersion` changes (which announces both style reloads and a replaced
 * `mapRef.current` instance while `mapRef` keeps its identity).
 *
 * The latest committed `effect` callback is read via `useEffectEvent`, so
 * inline closures do not cause spurious teardowns. Pass `options.deps` for
 * external values that should tear down and re-run the effect, and
 * `options.enabled` to gate it.
 *
 * Effects that install sources, layers, or images should compose with
 * `subscribeStyleLoaded(map, sync)` and return its dispose function.
 */
export type MapStyleEffectCallback = (
  map: maplibregl.Map,
  styleVersion: number,
) => ReturnType<EffectCallback>;

export function useMapStyleEffect(
  target: MapStyleTarget,
  effect: MapStyleEffectCallback,
  options?: UseMapStyleEffectOptions,
): void {
  const { mapRef, mapReady, styleVersion } = target;
  const enabled = options?.enabled ?? true;
  const deps = options?.deps ?? EMPTY_DEPS;

  const runEffect = useEffectEvent(effect);
  const activeRef = useRef<{
    deps: DependencyList;
    enabled: boolean;
    map: maplibregl.Map | null;
    styleVersion: number;
    cleanup: ReturnType<EffectCallback>;
  } | null>(null);

  useEffect(() => {
    const map = enabled && mapReady ? mapRef.current : null;
    const prev = activeRef.current;
    if (
      prev !== null &&
      prev.enabled === enabled &&
      prev.map === map &&
      prev.styleVersion === styleVersion &&
      depsEqual(prev.deps, deps)
    ) {
      return;
    }
    activeRef.current = null;
    prev?.cleanup?.();
    const cleanup = map ? runEffect(map, styleVersion) : undefined;
    activeRef.current = { deps: [...deps], enabled, map, styleVersion, cleanup };
  });

  useEffect(
    () => () => {
      activeRef.current?.cleanup?.();
      activeRef.current = null;
    },
    [],
  );
}
