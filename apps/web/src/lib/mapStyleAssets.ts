/** Which OpenMapX style variant to load, keyed on the resolved colour scheme. */
export type MapStyleVariant = "light" | "dark";

/** The bundled OpenMapX style document for a colour scheme. */
export function openMapXStyleUrl(variant: MapStyleVariant): string {
  return `/styles/${variant === "dark" ? "openmapx-dark.json" : "openmapx-streets.json"}`;
}
