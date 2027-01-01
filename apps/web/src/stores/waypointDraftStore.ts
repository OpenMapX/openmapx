import type { Waypoint } from "@openmapx/core";
import { create } from "zustand";

export interface WaypointDraft {
  text: string;
  /** The chosen stop the text was typed over, which can still be brought back. */
  replaced?: Waypoint;
}

/**
 * Text typed into the directions fields for stops without a place, by waypoint
 * id. The ids are unique to a trip, so a draft never reaches another one.
 */
interface WaypointDraftState {
  drafts: Record<string, WaypointDraft>;
  set: (waypointId: string, draft: WaypointDraft) => void;
  clear: (waypointId: string) => void;
  /** Keeps only these drafts. */
  retain: (drafts: Record<string, WaypointDraft>) => void;
}

export const useWaypointDraftStore = create<WaypointDraftState>((set) => ({
  drafts: {},
  set: (waypointId, draft) => set((s) => ({ drafts: { ...s.drafts, [waypointId]: draft } })),
  clear: (waypointId) =>
    set((s) => {
      if (!(waypointId in s.drafts)) return s;
      const { [waypointId]: _removed, ...drafts } = s.drafts;
      return { drafts };
    }),
  retain: (drafts) =>
    set((s) => (Object.keys(s.drafts).length === Object.keys(drafts).length ? s : { drafts })),
}));

/** Whether a stop's field holds typed text; blank text is not a choice. */
export function hasTypedStop(waypointId: string): boolean {
  const draft = useWaypointDraftStore.getState().drafts[waypointId];
  return (draft?.text.trim() ?? "") !== "";
}
