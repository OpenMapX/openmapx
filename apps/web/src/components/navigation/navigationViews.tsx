"use client";

import type { ReactNode } from "react";
import {
  type NavigationViewLoaders,
  NavigationViewLoadersContext,
} from "@/lib/navigation/navigationViewLoaders";
import type { OfflineRouteCoverage } from "@/lib/navigation/offlineRouteCoverage";
import { onDemandView } from "@/lib/onDemandView";

// Most visits never start a trip, so the map page does not carry the live
// navigation screens.
export const groundNavigationView = onDemandView<{ coverage: OfflineRouteCoverage }>(() =>
  import("./GroundNavigation").then((m) => m.GroundNavigation),
);
export const transitNavigationView = onDemandView<object>(() =>
  import("./TransitNavigation").then((m) => m.TransitNavigation),
);

const LOADERS: NavigationViewLoaders = {
  ground: groundNavigationView.load,
  transit: transitNavigationView.load,
};

/** Lets the Start buttons below fetch the live screens and wait for them. */
export function NavigationViewLoadersProvider({ children }: { children: ReactNode }) {
  return (
    <NavigationViewLoadersContext.Provider value={LOADERS}>
      {children}
    </NavigationViewLoadersContext.Provider>
  );
}
