"use client";

import { useNavigationStore } from "@openmapx/core";
import { useNow } from "@/lib/useNow";

/** How far (ms) the last reading's time may be from the clock to pass for the current speed. */
const READING_LASTS_MS = 10_000;

/**
 * How fast the trip under way goes in metres per second, as the receiver
 * measured it, never an estimate along the route. Null while there is no
 * current reading, and on foot.
 */
export function useMeasuredSpeed(): number | null {
  const measured = useNavigationStore((s) => (s.mode === "walking" ? null : s.measuredSpeed));
  const now = useNow();
  return measured && Math.abs(now - measured.atMs) <= READING_LASTS_MS ? measured.mps : null;
}
