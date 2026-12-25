import { create } from "zustand";
import type { BoundingBox } from "../types/geometry";
import type { SearchIntent } from "../types/search";
import { useOpeningHoursStore } from "./openingHoursStore";

const DAY_INDEX: Record<string, number> = {
  Sunday: 0,
  Monday: 1,
  Tuesday: 2,
  Wednesday: 3,
  Thursday: 4,
  Friday: 5,
  Saturday: 6,
};

interface NlpSearchState {
  intent: SearchIntent | null;
  resolvedBbox: BoundingBox | null;
  provider: string | null;
  isNlpActive: boolean;
  error: string | null;
  activate: (intent: SearchIntent, bbox: BoundingBox | null, provider: string | null) => void;
  setError: (error: string) => void;
  clear: () => void;
}

function applyTimeConstraint(intent: SearchIntent): void {
  const tc = intent.time_constraint;
  if (!tc) return;
  const oh = useOpeningHoursStore.getState();
  if (tc.type === "open_now") {
    oh.setOpeningHoursFilter("open_now");
  } else if (tc.type === "open_24h") {
    oh.setOpeningHoursFilter("open_24h");
  } else if (tc.type === "open_at") {
    const dayIndex = DAY_INDEX[tc.day] ?? null;
    const hour = parseInt(tc.time.split(":")[0] ?? "", 10);
    oh.setOpenAtFilter(dayIndex, Number.isNaN(hour) ? null : hour);
  }
}

export const useNlpSearchStore = create<NlpSearchState>((set) => ({
  intent: null,
  resolvedBbox: null,
  provider: null,
  isNlpActive: false,
  error: null,

  activate(intent, bbox, provider) {
    set({ intent, resolvedBbox: bbox, provider, isNlpActive: true, error: null });
    // The query applies `intent.filter` itself. Facets would add nothing here and
    // go on to filter the searches after this one.
    applyTimeConstraint(intent);
  },

  setError(error) {
    set({ error });
  },

  clear() {
    useOpeningHoursStore.getState().reset();
    set({ intent: null, resolvedBbox: null, provider: null, isNlpActive: false, error: null });
  },
}));
