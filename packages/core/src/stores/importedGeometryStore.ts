import { create } from "zustand";

export interface ImportedGeometry {
  /** Source file name, shown in the dismiss banner. */
  name: string;
  geojson: GeoJSON.FeatureCollection;
}

interface ImportedGeometryState {
  imported: ImportedGeometry | null;
  /** The features of the import whose tracks are taken the other way than in the file. */
  reversed: ReadonlySet<GeoJSON.Feature>;
  setImported: (imported: ImportedGeometry | null) => void;
  /** Turns the tracks of a feature round. */
  reverse: (feature: GeoJSON.Feature) => void;
  clearImported: () => void;
}

/**
 * Holds a user-imported GPX/GeoJSON/KML overlay (a route/track/places file
 * opened from the OS or the in-app importer). The map draws whatever is here;
 * clearing it removes the overlay.
 */
export const useImportedGeometryStore = create<ImportedGeometryState>((set) => ({
  imported: null,
  reversed: new Set(),
  setImported: (imported) => set({ imported, reversed: new Set() }),
  reverse: (feature) =>
    set(({ reversed }) => {
      const next = new Set(reversed);
      if (!next.delete(feature)) next.add(feature);
      return { reversed: next };
    }),
  clearImported: () => set({ imported: null, reversed: new Set() }),
}));
