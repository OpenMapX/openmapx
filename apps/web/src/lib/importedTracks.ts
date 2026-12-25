import {
  type ImportedGeometry,
  PANEL,
  useImportedGeometryStore,
  useSidebarStore,
} from "@openmapx/core";

/** The lines of one track, route or line in an imported file. */
export interface ImportedTrack {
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

export function importedTracks({ geojson }: ImportedGeometry): ImportedTrack[] {
  return geojson.features.flatMap(({ geometry, properties }) => {
    const lines = linesOf(geometry);
    return lines.length > 0 ? [{ name: properties?.name ?? "", lines }] : [];
  });
}

/**
 * Draws an imported file and opens the panel with its tracks. A panel that is
 * already open stays: the name of the file on the map leads to its tracks too.
 */
export function showImportedGeometry(imported: ImportedGeometry): void {
  useImportedGeometryStore.getState().setImported(imported);
  const { activeSidebarId, openSidebar, closeSidebar } = useSidebarStore.getState();
  const hasTracks = importedTracks(imported).length > 0;
  if (activeSidebarId === null && hasTracks) openSidebar(PANEL.IMPORTED);
  if (activeSidebarId === PANEL.IMPORTED && !hasTracks) closeSidebar();
}
