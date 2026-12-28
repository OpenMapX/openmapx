export const CYCLING_MIN_ZOOM = 10;

export const CYCLING_SOURCE_LAYER = "transportation";
export const CYCLING_POI_SOURCE_LAYER = "poi";

export const CYCLING_LAYER_IDS = {
  paths: "openmapx-cycling-paths",
  roads: "openmapx-cycling-roads",
  permitted: "openmapx-cycling-permitted",
  parking: "openmapx-cycling-parking",
  shops: "openmapx-cycling-shops",
  labels: "openmapx-cycling-labels",
} as const;

export const CYCLING_COLORS = {
  path: "#0D7C3D",
  road: "#2E8B57",
  permitted: "#7CB342",
  parking: "#1565C0",
  shop: "#6A1B9A",
  repair: "#E65100",
  rental: "#00838F",
} as const;
