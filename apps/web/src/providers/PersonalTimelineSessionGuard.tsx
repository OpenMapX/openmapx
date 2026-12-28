"use client";

import {
  PANEL,
  PERSONAL_TIMELINE_QUERY_KEY,
  usePersonalTimelineStore,
  useSession,
  useSidebarStore,
} from "@openmapx/core";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef } from "react";

/**
 * Clears all location-sensitive timeline memory before a changed session can
 * paint. Query keys are also owner-scoped, so the incoming user cannot observe
 * the previous owner's cache during the render that detects the transition.
 * The days read are also cleared when the timeline closes.
 */
export function PersonalTimelineSessionGuard() {
  const { data: session, isPending } = useSession();
  const queryClient = useQueryClient();
  const lastUserId = useRef<string | null>(null);
  const ownerId = session?.user?.id ?? null;
  const timelineOpen = useSidebarStore((state) => state.activeSidebarId === PANEL.TIMELINE);

  useLayoutEffect(() => {
    if (isPending) return;

    if (lastUserId.current && lastUserId.current !== ownerId) {
      const mutationCache = queryClient.getMutationCache();
      for (const mutation of mutationCache.findAll({
        mutationKey: PERSONAL_TIMELINE_QUERY_KEY,
        exact: false,
      })) {
        mutationCache.remove(mutation);
      }
      void queryClient.cancelQueries({ queryKey: PERSONAL_TIMELINE_QUERY_KEY });
      queryClient.removeQueries({ queryKey: PERSONAL_TIMELINE_QUERY_KEY });
      usePersonalTimelineStore.getState().resetForSession();
    }
    lastUserId.current = ownerId;
  }, [isPending, ownerId, queryClient]);

  // A privacy zone may be added in Dawarich before the timeline opens again. A day kept from
  // before would show what it hides, or move the map there.
  useEffect(() => {
    if (!timelineOpen || !ownerId) return;
    return () =>
      queryClient.removeQueries({ queryKey: [...PERSONAL_TIMELINE_QUERY_KEY, ownerId, "day"] });
  }, [ownerId, queryClient, timelineOpen]);

  return null;
}
