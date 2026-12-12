"use client";

import type { LanePath } from "@openmapx/core";
import { create } from "zustand";

/**
 * Whether 3D navigation is active on the main map, and what its layers share.
 * Set by `Navigation3dController` (the car map never mounts it, and its WebView
 * has its own JS context, so this stays inactive there). Integrations read it
 * through `useSceneSlot` and need no navigation knowledge of their own.
 */
export interface HighlightSpan {
  fromAlong: number;
  toAlong: number;
  /** The recommended lane's offset from the route line, positive right. */
  offsetMeters?: number;
  /** Where the car and the arrow are back on the route line, past the turn. */
  rejoinAlong?: number;
  /** The route and manoeuvre step it was computed for, so stale geometry is never shifted. */
  route?: object;
  stepIndex?: number;
}

/**
 * The display-only lane path a highlight defines, when it has a lane offset
 * and belongs to `route` (and to `stepIndex`, when given). Between a reroute
 * or a step change and the highlight's own cleanup, the old span must not
 * shift the new geometry.
 */
export function highlightLanePath(
  span: HighlightSpan | null,
  route?: object | null,
  stepIndex?: number,
): LanePath | null {
  if (!span?.offsetMeters || span.rejoinAlong === undefined) return null;
  if (span.route !== undefined && route !== undefined && span.route !== route) return null;
  if (span.stepIndex !== undefined && stepIndex !== undefined && span.stepIndex !== stepIndex) {
    return null;
  }
  return {
    fromAlong: span.fromAlong,
    toAlong: span.toAlong,
    rejoinAlong: span.rejoinAlong,
    offsetMeters: span.offsetMeters,
  };
}

export interface NavigationSceneState {
  active: boolean;
  /**
   * Along-route metres the lane highlight covers; the route is transparent
   * there. `offsetMeters` is the recommended lane's sideways distance from
   * the route line (positive right), where the manoeuvre arrow runs.
   */
  highlightSpan: HighlightSpan | null;
  /**
   * Along-route metres the raised manoeuvre arrow covers; the route ghost is
   * transparent there, or its 35% tint would turn the white arrow blue.
   */
  arrowSpan: { fromAlong: number; toAlong: number } | null;
  /** Road-node coordinate keys with a grounded pole in the last rendered scene. */
  drawnSignals: ReadonlySet<string>;
  setActive(active: boolean): void;
  setHighlightSpan(span: HighlightSpan | null): void;
  setArrowSpan(span: { fromAlong: number; toAlong: number } | null): void;
  setDrawnSignals(keys: ReadonlySet<string>): void;
}

export const useNavigationSceneStore = create<NavigationSceneState>((set) => ({
  active: false,
  highlightSpan: null,
  arrowSpan: null,
  drawnSignals: new Set<string>(),
  setActive: (active) =>
    set(
      active
        ? { active }
        : { active, highlightSpan: null, arrowSpan: null, drawnSignals: new Set<string>() },
    ),
  setHighlightSpan: (highlightSpan) => set({ highlightSpan }),
  setArrowSpan: (arrowSpan) => set({ arrowSpan }),
  setDrawnSignals: (drawnSignals) =>
    set((state) => {
      if (!state.active) return state;
      if (
        state.drawnSignals.size === drawnSignals.size &&
        [...drawnSignals].every((key) => state.drawnSignals.has(key))
      )
        return state;
      return { drawnSignals };
    }),
}));

export type SceneSlot = "scene-3d" | "area-overlays";

/** The slot the 3D scene's layers belong in. */
export function sceneSlot(active: boolean): SceneSlot {
  return active ? "scene-3d" : "area-overlays";
}

/** The 3D scene's slot right now; re-renders when 3D navigation starts or ends. */
export function useSceneSlot(): SceneSlot {
  return sceneSlot(useNavigationSceneStore((state) => state.active));
}
