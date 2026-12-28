import { createOverlayStore } from "@openmapx/core";

export type TideStationFilter = "all" | "tide" | "water-level" | "currents";

export type MarkerStatus = "loading" | "empty" | "zoom" | "partial" | "unavailable";

export const useNauticalStore = createOverlayStore({
  overlayId: "nautical",
  extra: {
    /** Master sub-layer toggles — independent within the nautical overlay. */
    showSeamarks: true,
    showDepth: false,
    showNoaaCharts: false,
    showHarbors: true,
    /** Show NOAA tide / water-level / currents station markers. */
    showTideStations: false,
    /** Sub-filter for which station types to display. */
    tideStationFilter: "all" as TideStationFilter,
    /** Why the map shows the markers it shows; null when they are all there. */
    harborsStatus: null as MarkerStatus | null,
    stationsStatus: null as MarkerStatus | null,
  },
  actions: (set) => ({
    setShowSeamarks: (v: boolean) => set({ showSeamarks: v }),
    setShowDepth: (v: boolean) => set({ showDepth: v }),
    setShowNoaaCharts: (v: boolean) => set({ showNoaaCharts: v }),
    setShowHarbors: (v: boolean) => set({ showHarbors: v }),
    setShowTideStations: (v: boolean) => set({ showTideStations: v }),
    setTideStationFilter: (f: TideStationFilter) => set({ tideStationFilter: f }),
    setHarborsStatus: (status: MarkerStatus | null) => set({ harborsStatus: status }),
    setStationsStatus: (status: MarkerStatus | null) => set({ stationsStatus: status }),
  }),
});
