import { createContext, useCallback, useContext, useEffect } from "react";

/** Fetch the screens a live trip needs. Each rejects when its code cannot be fetched. */
export interface NavigationViewLoaders {
  ground: () => Promise<unknown>;
  transit: () => Promise<unknown>;
}

/** Provided by the page that shows live trips, which knows the components. */
export const NavigationViewLoadersContext = createContext<NavigationViewLoaders | null>(null);

/**
 * Reports whether a trip's screen can be shown, fetching it if necessary.
 *
 * Call it where a Start button is on screen: mounting it already fetches the
 * screens, so pressing Start normally waits for nothing.
 */
export function useNavigationViewReady(): (kind: keyof NavigationViewLoaders) => Promise<boolean> {
  const loaders = useContext(NavigationViewLoadersContext);
  useEffect(() => {
    if (!loaders) return;
    for (const load of [loaders.ground, loaders.transit]) load().catch(() => {});
  }, [loaders]);
  return useCallback(
    async (kind) => {
      try {
        await loaders?.[kind]();
        return true;
      } catch {
        return false;
      }
    },
    [loaders],
  );
}
