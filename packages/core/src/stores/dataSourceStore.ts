import { create } from "zustand";
import type { BoundingBox } from "../types/geometry";

interface DataSourceState {
  activeSource: string | null;
  filters: Record<string, unknown>;
  areasVisible: boolean;
  inspectedArea: { id: string; fromMap: boolean } | null;
  selectedItem: { sourceId: string; itemId: string } | null;
  viewportBbox: BoundingBox | null;
  viewportZoom: number;
  /** The bbox used for the actual search query. Only updated on initial activation or "Search in this area". */
  searchBbox: BoundingBox | null;
  /** True when the map has moved since the last search. */
  mapMoved: boolean;
  hoveredItemId: string | null;

  setActiveSource: (id: string | null) => void;
  toggleSource: (id: string) => void;
  setFilter: (filterId: string, value: unknown) => void;
  clearFilters: () => void;
  setAreasVisible: (visible: boolean) => void;
  inspectArea: (id: string | null, fromMap?: boolean) => void;
  selectItem: (sourceId: string, itemId: string) => void;
  clearSelection: () => void;
  setViewport: (bbox: BoundingBox, zoom: number) => void;
  setSearchBbox: (bbox: BoundingBox) => void;
  setMapMoved: (moved: boolean) => void;
  setHoveredItemId: (id: string | null) => void;
}

const sourceDefaults = {
  filters: {},
  selectedItem: null,
  searchBbox: null,
  mapMoved: false,
  hoveredItemId: null,
  areasVisible: true,
  inspectedArea: null,
};

export const useDataSourceStore = create<DataSourceState>((set) => ({
  ...sourceDefaults,
  activeSource: null,
  viewportBbox: null,
  viewportZoom: 0,

  setActiveSource: (id) => set({ ...sourceDefaults, activeSource: id }),
  toggleSource: (id) =>
    set((state) => ({ ...sourceDefaults, activeSource: state.activeSource === id ? null : id })),
  setAreasVisible: (areasVisible) =>
    set(areasVisible ? { areasVisible } : { areasVisible, inspectedArea: null }),
  inspectArea: (id, fromMap = false) => set({ inspectedArea: id ? { id, fromMap } : null }),
  setFilter: (filterId, value) =>
    set((state) => ({ filters: { ...state.filters, [filterId]: value }, inspectedArea: null })),
  clearFilters: () => set({ filters: {}, inspectedArea: null }),
  selectItem: (sourceId, itemId) =>
    set({ selectedItem: { sourceId, itemId }, inspectedArea: null }),
  clearSelection: () => set({ selectedItem: null }),
  setViewport: (bbox, zoom) => set({ viewportBbox: bbox, viewportZoom: zoom }),
  setSearchBbox: (searchBbox) => set({ searchBbox }),
  setMapMoved: (mapMoved) => set({ mapMoved }),
  setHoveredItemId: (hoveredItemId) => set({ hoveredItemId }),
}));
