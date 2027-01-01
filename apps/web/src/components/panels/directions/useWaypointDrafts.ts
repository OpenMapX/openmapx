import type { Waypoint } from "@openmapx/core";
import { useCallback, useEffect, useMemo } from "react";
import { useWaypointDraftStore, type WaypointDraft } from "@/stores/waypointDraftStore";

export interface WaypointDrafts {
  /** What each field shows, in waypoint order: typed text, else the stored label. */
  values: string[];
  /** Record text typed into the field of a stop that has no place. */
  setDraft: (waypointId: string, draft: WaypointDraft) => void;
  /** Forget a waypoint's typed text, so the field shows its stored label again. */
  clearDraft: (waypointId: string) => void;
  /** The chosen stop that the typed text took the place of. */
  replacedStop: (waypointId: string) => Waypoint | undefined;
}

/**
 * Typed-but-uncommitted text for each directions field, kept per waypoint.
 *
 * Drafts are keyed by waypoint id, so they follow a stop through reorders and
 * reversals, disappear with a removed stop, and are not touched when another
 * waypoint changes (such as the origin being filled from a location fix). Typed
 * text names no place, so a draft only stands while its stop is unset. Once
 * something fills the stop, the stored value wins.
 */
export function useWaypointDrafts(waypoints: Waypoint[]): WaypointDrafts {
  const drafts = useWaypointDraftStore((s) => s.drafts);
  const setDraft = useWaypointDraftStore((s) => s.set);
  const clearDraft = useWaypointDraftStore((s) => s.clear);
  const retain = useWaypointDraftStore((s) => s.retain);

  const effective = useMemo(() => {
    const standing: Record<string, WaypointDraft> = {};
    for (const waypoint of waypoints) {
      const draft = drafts[waypoint.id];
      if (draft && !waypoint.coords && !waypoint.label) standing[waypoint.id] = draft;
    }
    return standing;
  }, [drafts, waypoints]);

  // Drop what no longer stands so an old draft cannot return once its stop is emptied.
  useEffect(() => retain(effective), [retain, effective]);

  const values = useMemo(
    () => waypoints.map((waypoint) => effective[waypoint.id]?.text ?? waypoint.label),
    [effective, waypoints],
  );

  const replacedStop = useCallback(
    (waypointId: string) => effective[waypointId]?.replaced,
    [effective],
  );

  return { values, setDraft, clearDraft, replacedStop };
}
