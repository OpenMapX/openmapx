import { classifySharedText, type SharedTextIntent } from "@openmapx/core/navigation";
import { create } from "zustand";

/** A train connection shared from another app, or text that only looks like one. */
export type SharedTrip = Extract<SharedTextIntent, { kind: "travel-plan" | "invalid-travel-plan" }>;

interface SharedTripState {
  /** What `SharedTripNotice` looks up in the timetable and opens. */
  trip: SharedTrip | null;
  open: (trip: SharedTrip) => void;
  close: () => void;
}

export const useSharedTripStore = create<SharedTripState>((set) => ({
  trip: null,
  open: (trip) => set({ trip }),
  close: () => set({ trip: null }),
}));

/** Opens the connection a shared or pasted text describes. False when it describes none. */
export function openTripFrom(text: string): boolean {
  const intent = classifySharedText(text, { webOrigin: window.location.origin });
  if (intent.kind !== "travel-plan" && intent.kind !== "invalid-travel-plan") return false;
  useSharedTripStore.getState().open(intent);
  return true;
}
