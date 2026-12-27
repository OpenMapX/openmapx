import { create } from "zustand";

interface SavedPlacesState {
  activeTab: "lists" | "labeled" | "trips";
  selectedListId: string | null;
  /** The opened list the map has yet to show the places of. */
  listToFrame: string | null;
  setActiveTab: (tab: "lists" | "labeled" | "trips") => void;
  /** Opens a list and shows its places on the map, or with `keepView` leaves the map where it is. */
  selectList: (listId: string, options?: { keepView?: boolean }) => void;
  listFramed: () => void;
  clearSelectedList: () => void;
}

export const useSavedPlacesStore = create<SavedPlacesState>((set) => ({
  activeTab: "lists",
  selectedListId: null,
  listToFrame: null,
  setActiveTab: (activeTab) => set({ activeTab }),
  selectList: (selectedListId, { keepView = false } = {}) =>
    set({ selectedListId, listToFrame: keepView ? null : selectedListId }),
  listFramed: () => set({ listToFrame: null }),
  clearSelectedList: () => set({ selectedListId: null, listToFrame: null }),
}));
