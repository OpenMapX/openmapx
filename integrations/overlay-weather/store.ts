import type {
  CurrentWeather,
  LngLat,
  RadarFrame,
  TemperatureUnit,
  WeatherSubLayer,
  WindSpeedUnit,
} from "@openmapx/core";
import { createOverlayStore } from "@openmapx/core";
import { type ContributingRecord, snapshotContributors } from "@openmapx/integration-framework";

/** Every sub-layer the overlay can render; all but radar need an OpenWeatherMap key. */
export const WEATHER_SUB_LAYERS: { key: WeatherSubLayer; needsOwm: boolean }[] = [
  { key: "radar", needsOwm: false },
  { key: "temperature", needsOwm: true },
  { key: "clouds", needsOwm: true },
  { key: "wind", needsOwm: true },
  { key: "pressure", needsOwm: true },
  { key: "precipitation", needsOwm: true },
];

/**
 * The sub-layer to actually render. `activeSubLayer` records what was asked
 * for (a deep link, or a choice made before an OWM key was removed) and is
 * kept so it takes effect as soon as OWM is available; until then an OWM
 * layer would only produce 503 tiles, so radar, which needs no key, stands in.
 */
export function effectiveWeatherSubLayer(state: {
  activeSubLayer: WeatherSubLayer;
  owmAvailable: boolean;
}): WeatherSubLayer {
  const needsOwm =
    WEATHER_SUB_LAYERS.find((layer) => layer.key === state.activeSubLayer)?.needsOwm ?? true;
  return needsOwm && !state.owmAvailable ? "radar" : state.activeSubLayer;
}

/**
 * The frame to show when the list of radar images changes: "now", the newest
 * measured one, for whoever looks at that or has just opened the layer, and
 * otherwise the same image or, once it is gone, the closest one.
 */
function nextRadarFrameIndex(
  shown: {
    radarPastFrames: RadarFrame[];
    radarNowcastFrames: RadarFrame[];
    radarFrameIndex: number;
  },
  past: RadarFrame[],
  nowcast: RadarFrame[],
): number {
  const frame = [...shown.radarPastFrames, ...shown.radarNowcastFrames][shown.radarFrameIndex];
  if (!frame || shown.radarFrameIndex === shown.radarPastFrames.length - 1)
    return Math.max(past.length - 1, 0);
  const frames = [...past, ...nowcast];
  const index = frames.findIndex(({ time }) => time >= frame.time);
  return index < 0 ? Math.max(frames.length - 1, 0) : index;
}

export const useWeatherStore = createOverlayStore({
  overlayId: "weather",
  extra: {
    activeSubLayer: "radar" as WeatherSubLayer,
    owmAvailable: false,

    radarPlaying: false,
    radarFrameIndex: 0,
    radarPastFrames: [] as RadarFrame[],
    radarNowcastFrames: [] as RadarFrame[],
    radarHost: "",
    radarUpdatedAt: null as number | null,

    currentWeather: null as CurrentWeather | null,
    /** The last request for the current weather failed. */
    currentWeatherFailed: false,
    currentWeatherLocation: undefined as LngLat | undefined,
    locationName: "",
    currentWeatherContributors: [] as NonNullable<ContributingRecord["contributors"]>,
    locationNameContributors: [] as NonNullable<ContributingRecord["contributors"]>,

    temperatureUnit: "celsius" as TemperatureUnit,
    windSpeedUnit: "kmh" as WindSpeedUnit,

    loading: false,
    radarLoading: false,
    radarUnavailable: false,
  },
  actions: (set) => ({
    setActiveSubLayer: (layer: WeatherSubLayer) => set({ activeSubLayer: layer }),
    setOwmAvailable: (available: boolean) => set({ owmAvailable: available }),
    setRadarPlaying: (playing: boolean) => set({ radarPlaying: playing }),
    setRadarFrameIndex: (index: number) => set({ radarFrameIndex: index }),
    setRadarMeta: (host: string, past: RadarFrame[], nowcast: RadarFrame[]) =>
      set((state) => ({
        radarHost: host,
        radarPastFrames: past,
        radarNowcastFrames: nowcast,
        radarFrameIndex: nextRadarFrameIndex(state, past, nowcast),
        radarUpdatedAt: host ? Date.now() : null,
      })),
    setCurrentWeather: (
      weather: CurrentWeather | null,
      contributors: NonNullable<ContributingRecord["contributors"]> = [],
      location?: LngLat,
    ) =>
      set({
        currentWeather: weather,
        currentWeatherLocation: location,
        currentWeatherContributors: snapshotContributors(contributors),
      }),
    setLocationName: (
      name: string,
      contributors: NonNullable<ContributingRecord["contributors"]> = [],
    ) => set({ locationName: name, locationNameContributors: snapshotContributors(contributors) }),
    setTemperatureUnit: (unit: TemperatureUnit) => set({ temperatureUnit: unit }),
    setWindSpeedUnit: (unit: WindSpeedUnit) => set({ windSpeedUnit: unit }),
    setLoading: (loading: boolean) => set({ loading }),
    setRadarLoading: (loading: boolean) => set({ radarLoading: loading }),
    setRadarUnavailable: (unavailable: boolean) => set({ radarUnavailable: unavailable }),
  }),
  onClose: () => ({
    radarPlaying: false,
    radarFrameIndex: 0,
    currentWeather: null,
    currentWeatherFailed: false,
    currentWeatherLocation: undefined,
    currentWeatherContributors: [],
    locationNameContributors: [],
    locationName: "",
  }),
});
