"use client";

import { type FixInput, simulatePositions, useNavigationStore } from "@openmapx/core";
import { useEffect, useMemo, useRef } from "react";
import { SIM_INTERVAL_MS, useNavSimStore } from "./navSimStore";

/**
 * Drop-in replacement for {@link useWatchPosition} that replays synthetic GPS
 * fixes along the active route instead of reading the device. Feeds the SAME
 * `onFix` the device positions go to, so the whole trip (snap, progress, voice,
 * off-route, reroute, speed limit) runs unchanged.
 *
 * Fixes are regenerated whenever the route changes — including after a reroute,
 * which begins at the current position, so playback continues seamlessly from
 * the start of the new geometry. With the off-route offset on, every fix sits
 * laterally off the line, so a reroute fires, applies, and (still offset)
 * re-trips — a continuous reroute-stress loop until the offset is cleared.
 */
export function useSimulatedPosition(active: boolean, onFix: (fix: FixInput) => void): void {
  const onFixRef = useRef(onFix);
  onFixRef.current = onFix;

  const route = useNavigationStore((s) => s.route);
  const enabled = useNavSimStore((s) => s.enabled);
  const speedMps = useNavSimStore((s) => s.speedMps);
  const playbackRate = useNavSimStore((s) => s.playbackRate);
  const offsetMeters = useNavSimStore((s) => s.offsetMeters);

  const idxRef = useRef(0);

  const fixes = useMemo(() => {
    if (!active || !enabled || !route || route.geometry.length < 2) return null;
    return simulatePositions(route.geometry, {
      speedMps,
      intervalMs: SIM_INTERVAL_MS,
      offsetMeters,
    });
  }, [active, enabled, route, speedMps, offsetMeters]);

  // Restart playback from the top when the fix set changes (new route / speed /
  // offset) — but NOT when only the playback rate changes (handled below).
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset is keyed on the fix set identity.
  useEffect(() => {
    idxRef.current = 0;
  }, [fixes]);

  useEffect(() => {
    if (!fixes) return;
    const tickMs = Math.max(50, SIM_INTERVAL_MS / playbackRate);
    let lastTickAt: number | null = null;
    const id = setInterval(() => {
      // A busy main thread delivers ticks late. Advance by the ticks that
      // actually elapsed, so a fix's position matches its delivery stamp; a
      // one-step fix stamped late reads as the car falling back.
      const now = Date.now();
      const steps = lastTickAt === null ? 1 : Math.max(1, Math.round((now - lastTickAt) / tickMs));
      lastTickAt = now;
      // A stall past the end still delivers the final fix, so the drive arrives.
      const index = Math.min(
        idxRef.current + steps - 1,
        Math.max(idxRef.current, fixes.length - 1),
      );
      const fix = fixes[index];
      if (!fix) {
        clearInterval(id);
        return;
      }
      // Stamp at delivery rather than reusing the generated clock, which is
      // zero-based and would make every epoch derived from a fix — the ETA,
      // and so the faster-route check that compares it against `Date.now()` —
      // read as decades in the past. Delivery time is also what a real
      // receiver reports, so it stays honest at any playback rate.
      idxRef.current = index + 1;
      onFixRef.current({ ...fix, timestampMs: now });
    }, tickMs);
    return () => clearInterval(id);
  }, [fixes, playbackRate]);
}
