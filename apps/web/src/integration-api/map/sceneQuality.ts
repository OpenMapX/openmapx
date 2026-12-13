"use client";

import type { Map as MapLibreMap } from "maplibre-gl";
import { create } from "zustand";

const useDetail = create(() => ({ reduced: false }));

/** Shared by optional scenery only. Navigation cues always retain their own budgets. */
export function useReducedSceneDetail(): boolean {
  return useDetail((s) => s.reduced);
}

const WINDOW_MS = 5_000;

/**
 * Observe the browser frame that drew the main map. Two poor windows shed
 * optional work. Four healthy windows allow a retry once the camera settles.
 * Measure only rendered frames: sparse GPS fixes and an idle map are cheap,
 * even when a long time passes between two render events.
 */
export function monitorSceneQuality(map: MapLibreMap): () => void {
  let pending: number | undefined;
  let start = 0;
  let elapsed = 0;
  let frames = 0;
  let slow = 0;
  let poor = 0;
  let healthy = 0;
  function recover() {
    if (healthy >= 4 && !map.isMoving() && useDetail.getState().reduced) {
      useDetail.setState({ reduced: false });
    }
  }

  function sample(now: number) {
    pending = undefined;
    const duration = now - start;
    if (duration <= 0 || duration > 500 || document.visibilityState === "hidden") return;
    elapsed += duration;
    frames++;
    if (duration > 50) slow++;
    if (elapsed < WINDOW_MS) return;

    // Leave room for stable 30 Hz displays and for occasional tile uploads.
    const mean = elapsed / frames;
    const fraction = slow / frames;
    poor = mean > 40 || fraction > 0.1 ? poor + 1 : 0;
    healthy = mean <= 36 && fraction < 0.02 ? healthy + 1 : 0;
    elapsed = frames = slow = 0;
    if (poor === 2 && !useDetail.getState().reduced) useDetail.setState({ reduced: true });
    recover();
  }

  function rendered() {
    if (pending !== undefined || document.visibilityState === "hidden" || map.getPitch() <= 0.5)
      return;
    // The animation timeline shares the rAF clock. A single observation
    // after a render never schedules another render or starts an idle loop.
    const timestamp = document.timeline?.currentTime;
    if (typeof timestamp !== "number") return;
    start = timestamp;
    pending = window.requestAnimationFrame(sample);
  }

  map.on("render", rendered);
  map.on("moveend", recover);
  return () => {
    map.off("render", rendered);
    map.off("moveend", recover);
    if (pending !== undefined) window.cancelAnimationFrame(pending);
    if (useDetail.getState().reduced) useDetail.setState({ reduced: false });
  };
}
