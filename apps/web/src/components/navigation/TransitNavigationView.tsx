"use client";

import { useNavigationStore } from "@openmapx/core";
import { LiveNavigationView } from "./LiveNavigationView";
import { transitNavigationView } from "./navigationViews";

const NO_PROPS = {};

/** Shows the transit navigation screen while a transit trip runs, and nothing otherwise. */
export function TransitNavigationView() {
  const running = useNavigationStore(
    (s) => s.status !== "idle" && s.kind === "transit" && s.itinerary !== null,
  );
  return running ? <LiveNavigationView view={transitNavigationView} viewProps={NO_PROPS} /> : null;
}
