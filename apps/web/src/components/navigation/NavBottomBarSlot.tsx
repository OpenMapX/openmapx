"use client";

import { useNavigationStore, useSettingsStore } from "@openmapx/core";
import type { ReactNode } from "react";
import { useRouteSearchStore } from "@/lib/navigation/routeSearchStore";
import { useNavigationMutations } from "@/lib/navigation/trip/useNavigationMutations";
import { useTripStops } from "@/lib/navigation/trip/useTripStops";
import { NavBottomBar } from "./NavBottomBar";

interface Props {
  /** Desktop-only chevron for revealing the nav menu; the cold owner supplies it. */
  menuToggle?: ReactNode;
}

/**
 * The distance/time/ETA readout. Subscribes to `progress` and `route` itself
 * so it re-renders on every fix without dragging the cold layout (or the
 * dialogs/menu the layout also owns) along with it.
 */
export function NavBottomBarSlot({ menuToggle }: Props) {
  const route = useNavigationStore((s) => s.route);
  const progress = useNavigationStore((s) => s.progress);
  const units = useSettingsStore((s) => s.units);
  const followsTrack = useNavigationStore((s) => s.followsTrack);
  const { endNavigation } = useNavigationMutations();
  const openRouteSearch = useRouteSearchStore((s) => s.openPicker);
  const routeSearchOpen = useRouteSearchStore((s) => s.open);

  const distanceRemaining = progress?.distanceRemaining ?? route?.distance ?? 0;
  const durationRemaining = progress?.durationRemaining ?? route?.duration ?? 0;
  // The arrival counts the stays planned at stops ahead; the remaining time is the drive alone.
  const destination = useTripStops().at(-1);
  const etaEpochMs =
    destination?.arrivalMs ?? progress?.etaEpochMs ?? Date.now() + durationRemaining * 1000;

  return (
    <NavBottomBar
      distanceRemaining={distanceRemaining}
      durationRemaining={durationRemaining}
      etaEpochMs={etaEpochMs}
      // A stop along the way would replace the track with a planned route.
      onSearch={routeSearchOpen || followsTrack ? undefined : openRouteSearch}
      onEnd={() => void endNavigation()}
      units={units}
      menuToggle={menuToggle}
    />
  );
}
