/** Filesystem-safe name carrying the departure instant the artifact was computed for. */
export function transitIsochroneFilename(queryTime: string): string {
  const stamp = queryTime.replace(/[:.]/g, "-").replace(/Z$/, "");
  return `transit-isochrone-${stamp}.geojson`;
}

/**
 * The file of an already-fetched isochrone FeatureCollection.
 *
 * The collection is the one the client already holds, so exporting never
 * triggers a second sampling run. It carries its own `openmapx` provenance
 * member, which is what keeps the saved file honest about its sampling
 * resolution, accuracy, and attribution once it leaves the app.
 */
export function transitIsochroneFile(collection: GeoJSON.FeatureCollection): Blob {
  return new Blob([JSON.stringify(collection, null, 2)], { type: "application/geo+json" });
}
