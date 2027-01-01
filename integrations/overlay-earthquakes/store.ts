import { createOverlayStore } from "@openmapx/core";

export const useEarthquakeStore = createOverlayStore({
  overlayId: "earthquakes",
  extra: {
    loading: false,
    timeRange: "week" as "hour" | "day" | "week" | "month",
    minMagnitude: 2.5,
    colorMode: "depth" as "depth" | "recency",
    showHeatmap: false,
    lastUpdated: null as number | null,
    /** The last refresh failed: no hazards source answered, which is not "no earthquakes". */
    unavailable: false,
    /** The last answer says that something may be missing from it. */
    partial: false,
  },
  actions: (set) => ({
    setLoading: (loading: boolean) => set({ loading }),
    setUnavailable: (unavailable: boolean) => set({ unavailable }),
    setPartial: (partial: boolean) => set({ partial }),
    setTimeRange: (timeRange: "hour" | "day" | "week" | "month") => set({ timeRange }),
    setMinMagnitude: (minMagnitude: number) => set({ minMagnitude }),
    setColorMode: (colorMode: "depth" | "recency") => set({ colorMode }),
    setShowHeatmap: (showHeatmap: boolean) => set({ showHeatmap }),
    setLastUpdated: (lastUpdated: number) => set({ lastUpdated }),
  }),
});
