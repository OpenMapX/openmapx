import { createOverlayStore } from "@openmapx/core";

export type GibsLayerId =
  | "trueColor"
  | "trueColorViirs"
  | "nightLights"
  | "vegetation"
  | "snowCover"
  | "seaSurfaceTemp"
  | "aerosol";

export interface GibsLayerDef {
  id: GibsLayerId;
  identifier: string;
  tileMatrixSet: string;
  format: "jpg" | "png";
  maxZoom: number;
  labelKey: string;
}

export interface LayerCapability {
  /** The newest day the product has. */
  defaultDate: string;
  startDate: string;
  legend?: string;
}

export type Capabilities = Record<string, LayerCapability>;

/**
 * Daily products of NOAA-20, whose instrument replaces those of Terra and Suomi NPP.
 * Terra delivered until December 2026 and stays for the years before 2018.
 */
export const GIBS_LAYERS: readonly [GibsLayerDef, ...GibsLayerDef[]] = [
  {
    id: "trueColorViirs",
    identifier: "VIIRS_NOAA20_CorrectedReflectance_TrueColor",
    tileMatrixSet: "GoogleMapsCompatible_Level9",
    format: "jpg",
    maxZoom: 9,
    labelKey: "trueColorViirs",
  },
  {
    id: "trueColor",
    identifier: "MODIS_Terra_CorrectedReflectance_TrueColor",
    tileMatrixSet: "GoogleMapsCompatible_Level9",
    format: "jpg",
    maxZoom: 9,
    labelKey: "trueColor",
  },
  {
    id: "nightLights",
    identifier: "VIIRS_NOAA20_GapFilled_BRDF_Corrected_DayNightBand_Radiance",
    tileMatrixSet: "GoogleMapsCompatible_Level8",
    format: "png",
    maxZoom: 8,
    labelKey: "nightLights",
  },
  {
    id: "vegetation",
    identifier: "VIIRS_NOAA20_NDVI_8Day",
    tileMatrixSet: "GoogleMapsCompatible_Level8",
    format: "png",
    maxZoom: 8,
    labelKey: "vegetation",
  },
  {
    id: "snowCover",
    identifier: "VIIRS_NOAA20_NDSI_Snow_Cover",
    tileMatrixSet: "GoogleMapsCompatible_Level8",
    format: "png",
    maxZoom: 8,
    labelKey: "snowCover",
  },
  {
    id: "seaSurfaceTemp",
    identifier: "GHRSST_L4_MUR_Sea_Surface_Temperature",
    tileMatrixSet: "GoogleMapsCompatible_Level7",
    format: "png",
    maxZoom: 7,
    labelKey: "seaSurfaceTemp",
  },
  {
    id: "aerosol",
    identifier: "VIIRS_NOAA20_AOD_Deep_Blue_Land_Ocean",
    tileMatrixSet: "GoogleMapsCompatible_Level6",
    format: "png",
    maxZoom: 6,
    labelKey: "aerosol",
  },
];

export function today(): string {
  return new Date().toISOString().slice(0, 10);
}

export function dayBefore(date: string): string {
  return new Date(Date.parse(date) - 86_400_000).toISOString().slice(0, 10);
}

/**
 * The day to show: the picked one if the product has it. Without a pick, the day
 * before the newest one, which is still being filled as the satellite passes.
 */
export function shownDate(picked: string | null, capability: LayerCapability | undefined): string {
  const newest = capability?.defaultDate ?? today();
  // A product with a single day has none before its newest one.
  const latest = newest === capability?.startDate ? newest : dayBefore(newest);
  if (!picked) return latest;
  if (!capability) return picked;
  if (picked > capability.defaultDate) return latest;
  return picked < capability.startDate ? capability.startDate : picked;
}

export const useSatelliteStore = createOverlayStore({
  overlayId: "satellite",
  extra: {
    activeLayer: GIBS_LAYERS[0].id,
    /** The day someone picked. */
    date: null as string | null,
    opacity: 0.85,
    loading: false,
    capabilities: null as Capabilities | null,
  },
  actions: (set) => ({
    setActiveLayer: (layer: GibsLayerId) => set({ activeLayer: layer }),
    setDate: (date: string) => set({ date }),
    setOpacity: (opacity: number) => set({ opacity }),
    setLoading: (loading: boolean) => set({ loading }),
    setCapabilities: (capabilities: Capabilities | null) => set({ capabilities }),
  }),
  onClose: () => ({
    activeLayer: GIBS_LAYERS[0].id,
    date: null as string | null,
    opacity: 0.85,
    loading: false,
    capabilities: null as Capabilities | null,
  }),
});
