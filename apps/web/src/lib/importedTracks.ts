import {
  type ImportedGeometry,
  PANEL,
  useImportedGeometryStore,
  useSidebarStore,
} from "@openmapx/core";

/** The lines of one track, route or line in an imported file. */
export interface ImportedTrack {
  /** What the file holds, whichever way the lines run here. */
  feature: GeoJSON.Feature;
  /** "" when the file does not name it. */
  name: string;
  lines: GeoJSON.Position[][];
}

function linesOf(geometry: GeoJSON.Geometry): GeoJSON.Position[][] {
  switch (geometry.type) {
    case "LineString":
      return [geometry.coordinates];
    case "MultiLineString":
      return geometry.coordinates;
    case "GeometryCollection":
      return geometry.geometries.flatMap(linesOf);
    default:
      return [];
  }
}

export const hasTracks = ({ geojson }: ImportedGeometry): boolean =>
  geojson.features.some(({ geometry }) => linesOf(geometry).length > 0);

export function importedTracks({ geojson }: ImportedGeometry, display = geojson): ImportedTrack[] {
  return geojson.features.flatMap((feature, index) => {
    // Reversal is keyed by the original feature, even when its line is shifted on the map.
    const lines = linesOf(display.features[index]?.geometry ?? feature.geometry);
    return lines.length > 0 ? [{ feature, name: feature.properties?.name ?? "", lines }] : [];
  });
}

/** The track from its end to its start. */
export const turnedRound = (track: ImportedTrack): ImportedTrack => ({
  ...track,
  lines: track.lines.map((line) => line.toReversed()).reverse(),
});

/**
 * Draws an imported file and opens the panel with its tracks. A panel that is
 * already open stays: the name of the file on the map leads to its tracks too.
 */
export function showImportedGeometry(imported: ImportedGeometry): void {
  useImportedGeometryStore.getState().setImported(imported);
  const { activeSidebarId, openSidebar, closeSidebar } = useSidebarStore.getState();
  if (activeSidebarId === null && hasTracks(imported)) openSidebar(PANEL.IMPORTED);
  if (activeSidebarId === PANEL.IMPORTED && !hasTracks(imported)) closeSidebar();
}
