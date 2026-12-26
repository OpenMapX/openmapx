"use client";

import { type NavProgress, useNavigationStore } from "@openmapx/core";
import { useMemo } from "react";
import { useMobileRuntimeContext } from "@/lib/mobile/MobileRuntimeProvider";
import { useTripResume } from "@/lib/navigation/trip/useTripResume";
import { useOfflineRouteCoverage } from "@/lib/navigation/useOfflineRouteCoverage";
import { useWarmChunksOnIdle } from "@/lib/warmChunksOnIdle";
import { LiveNavigationView } from "./LiveNavigationView";
import { NavigationConnectivityTracker } from "./NavigationConnectivityTracker";
import { NavigationSessionResumeDialog } from "./NavigationSessionResumeDialog";
import { groundNavigationView, transitNavigationView } from "./navigationViews";

// A trip must resume, and a planned one start, without a connection.
const OFFLINE_VIEWS = [groundNavigationView.load, transitNavigationView.load];

/**
 * The gate: picks which of three navigation roots to show — the resume prompt,
 * nothing, or the live chrome — from `status`/`kind` alone, so nothing those
 * roots do ever re-renders this component or each other. The hooks for a saved
 * trip are unconditional because they are what finds one while idle.
 */
export function NavigationView() {
  const status = useNavigationStore((s) => s.status);
  const kind = useNavigationStore((s) => s.kind);
  const { pageTrip } = useMobileRuntimeContext();
  const { pending, accept, discard } = useTripResume();
  const savedRoute = useMemo(() => {
    if (pending?.session.kind !== "ground") return null;
    const { startPackage, progress } = pending.session.payload;
    return {
      geometry: startPackage.route.geometry,
      position: (progress as NavProgress | null)?.snapped,
    };
  }, [pending]);
  const coverage = useOfflineRouteCoverage(savedRoute);
  useWarmChunksOnIdle(
    useMemo(() => (pageTrip ? [...OFFLINE_VIEWS, pageTrip.load] : OFFLINE_VIEWS), [pageTrip]),
  );

  // Ground nav only; transit navigation is handled by TransitNavigationView.
  const active = status !== "idle" && kind === "ground";

  return (
    <>
      <NavigationConnectivityTracker />
      {pending && status === "idle" ? (
        <NavigationSessionResumeDialog
          session={pending.session}
          coverage={coverage}
          onResume={accept}
          onDiscard={discard}
        />
      ) : active ? (
        <LiveNavigationView view={groundNavigationView} viewProps={{ coverage }} />
      ) : null}
    </>
  );
}
