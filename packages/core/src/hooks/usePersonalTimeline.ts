import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  connectTimeline,
  disconnectTimeline,
  getPersonalTimelineDay,
  getTimelineConnection,
  PersonalTimelineApiError,
  testTimelineConnection,
} from "../api/personalTimeline";
import type {
  ConnectPersonalTimelineRequest,
  PersonalTimelineDayV1,
  TimelineConnectionView,
} from "../types/personalTimeline";
import type { MutationHookOptions } from "./mutationErrorDisplay";
import { expectedOwner } from "./personalWrite";

export const PERSONAL_TIMELINE_QUERY_KEY = ["personalTimeline"] as const;

export const personalTimelineOwnerQueryKey = (ownerId: string) =>
  [...PERSONAL_TIMELINE_QUERY_KEY, ownerId] as const;

export const personalTimelineConnectionQueryKey = (ownerId: string) =>
  [...personalTimelineOwnerQueryKey(ownerId), "connection"] as const;

export const personalTimelineDayQueryKey = (ownerId: string, timeZone: string, date: string) =>
  [...personalTimelineOwnerQueryKey(ownerId), "day", timeZone, date] as const;

export function useTimelineConnection(ownerId: string) {
  return useQuery<TimelineConnectionView, PersonalTimelineApiError>({
    queryKey: personalTimelineConnectionQueryKey(ownerId),
    queryFn: ({ signal }) => getTimelineConnection({ ...expectedOwner(ownerId), signal }),
  });
}

export function useConnectTimeline(ownerId: string, options: MutationHookOptions = {}) {
  const queryClient = useQueryClient();
  const mutationKey = [...personalTimelineOwnerQueryKey(ownerId), "connect"] as const;
  const mutation = useMutation<
    TimelineConnectionView,
    PersonalTimelineApiError,
    ConnectPersonalTimelineRequest
  >({
    ...options,
    mutationKey,
    mutationFn: (request) => connectTimeline(request, expectedOwner(ownerId)),
    networkMode: "always",
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: personalTimelineOwnerQueryKey(ownerId) }),
  });

  return {
    ...mutation,
    reset: () => {
      mutation.reset();
      const mutationCache = queryClient.getMutationCache();
      for (const cached of mutationCache.findAll({ mutationKey, exact: true })) {
        // A pending request cannot be cancelled by MutationCache removal. Its
        // owner-liveness is handled by the session guard; only settled entries
        // are eligible for synchronous credential eviction here.
        if (cached.state.status !== "pending") mutationCache.remove(cached);
      }
    },
  };
}

export function useTestTimelineConnection(ownerId: string, options: MutationHookOptions = {}) {
  const queryClient = useQueryClient();
  return useMutation<TimelineConnectionView, PersonalTimelineApiError, void>({
    ...options,
    mutationKey: [...personalTimelineOwnerQueryKey(ownerId), "test"],
    mutationFn: () => testTimelineConnection(expectedOwner(ownerId)),
    networkMode: "always",
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: personalTimelineOwnerQueryKey(ownerId) }),
  });
}

export function useDisconnectTimeline(ownerId: string, options: MutationHookOptions = {}) {
  const queryClient = useQueryClient();
  return useMutation<{ ok: true }, PersonalTimelineApiError, void>({
    ...options,
    mutationKey: [...personalTimelineOwnerQueryKey(ownerId), "disconnect"],
    mutationFn: () => disconnectTimeline(expectedOwner(ownerId)),
    networkMode: "always",
    onSuccess: () => {
      queryClient.removeQueries({ queryKey: personalTimelineOwnerQueryKey(ownerId) });
    },
  });
}

/** One day in the connection's time zone, which decides where the day begins. */
export function usePersonalTimelineDay(
  ownerId: string,
  date: string,
  timeZone: string,
  enabled: boolean,
) {
  const queryClient = useQueryClient();
  return useQuery<PersonalTimelineDayV1, PersonalTimelineApiError>({
    queryKey: personalTimelineDayQueryKey(ownerId, timeZone, date),
    queryFn: async ({ signal }) => {
      const day = await getPersonalTimelineDay(date, { ...expectedOwner(ownerId), signal });
      if (day.timeZone === timeZone) return day;
      // The time zone was changed in Dawarich. Once the connection is read again and names the
      // new one, the day is read for that instead. This happens during the pause before the
      // retry below, so the error only shows if the connection still names the old one.
      await queryClient.invalidateQueries({
        queryKey: personalTimelineConnectionQueryKey(ownerId),
      });
      throw new PersonalTimelineApiError(503, "TIMELINE_UPSTREAM_UNAVAILABLE", null);
    },
    enabled,
    staleTime: 30_000,
    gcTime: 5 * 60_000,
    retry: (failureCount, error) =>
      failureCount === 0 &&
      error instanceof PersonalTimelineApiError &&
      error.status === 503 &&
      error.code === "TIMELINE_UPSTREAM_UNAVAILABLE",
  });
}
