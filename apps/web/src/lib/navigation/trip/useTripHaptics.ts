"use client";

import { useNavigationStore } from "@openmapx/core";
import { SILENT_ALERT_TYPES } from "@openmapx/core/navigation";
import { useEffect, useRef } from "react";
import { haptics } from "../../haptics";

/** Runs `pulse` when `event` becomes another one than before; null is none. */
function usePulse(event: unknown, pulse: () => void) {
  const last = useRef(event);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a pulse belongs to its event alone.
  useEffect(() => {
    if (last.current === event) return;
    last.current = event;
    if (event) pulse();
  }, [event]);
}

/** Buzzes for what a traveller should notice on a trip without looking. */
export function useTripHaptics(): void {
  const rerouting = useNavigationStore((s) => s.status === "rerouting");
  const offer = useNavigationStore((s) => s.routeOffer?.offerId);
  const alert = useNavigationStore(({ activeAlert }) =>
    activeAlert && !SILENT_ALERT_TYPES.has(activeAlert.type) ? activeAlert.id : null,
  );
  const arrived = useNavigationStore((s) => s.status === "arrived");
  usePulse(rerouting, haptics.warn);
  usePulse(offer, haptics.warn);
  usePulse(alert, haptics.warn);
  usePulse(arrived, haptics.success);
}
