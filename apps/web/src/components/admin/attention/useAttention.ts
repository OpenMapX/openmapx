"use client";

import {
  acknowledgeAdminAttention,
  listAdminAttention,
  unwrapAdminResponse,
} from "@openmapx/core/api-admin-sdk";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useSyncExternalStore } from "react";
import {
  ACTIVITY_READ_TIMEOUT_MS,
  useActivityClient,
} from "@/components/admin/activity/activityQueries";

const OPEN_FORM =
  '[role="dialog"] form, [role="dialog"] input, [role="dialog"] textarea, [role="dialog"] select';
function canRefresh() {
  return (
    document.visibilityState !== "hidden" &&
    ![...document.querySelectorAll(OPEN_FORM)].some((form) => !form.closest('[aria-hidden="true"]'))
  );
}
const pollingListeners = new Set<() => void>();
let pollingSafe = false;
let pollingObserver: MutationObserver | null = null;
function updatePollingSafety() {
  const next = canRefresh();
  if (next === pollingSafe) return;
  pollingSafe = next;
  for (const notify of pollingListeners) notify();
}
function subscribePollingSafety(notify: () => void) {
  if (pollingListeners.size === 0) {
    pollingSafe = canRefresh();
    document.addEventListener("visibilitychange", updatePollingSafety);
    pollingObserver = new MutationObserver(updatePollingSafety);
    pollingObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["role", "aria-hidden"],
    });
  }
  pollingListeners.add(notify);
  return () => {
    pollingListeners.delete(notify);
    if (pollingListeners.size === 0) {
      document.removeEventListener("visibilitychange", updatePollingSafety);
      pollingObserver?.disconnect();
      pollingObserver = null;
    }
  };
}
const getPollingSafety = () => (pollingListeners.size === 0 ? canRefresh() : pollingSafe);
const serverCanRefresh = () => false;

export function useAttentionPollingSafe() {
  return useSyncExternalStore(subscribePollingSafety, getPollingSafety, serverCanRefresh);
}

/** One cache per API origin for the header and navigation. Pause polling beneath an open form. */
export function useAttentionItems({ enabled = true }: { enabled?: boolean } = {}) {
  const { client, apiUrl } = useActivityClient();
  const safe = useAttentionPollingSafe();
  return useQuery({
    queryKey: ["admin", "attention", apiUrl],
    queryFn: async ({ signal }) =>
      unwrapAdminResponse(
        await listAdminAttention({ client, signal, timeoutMs: ACTIVITY_READ_TIMEOUT_MS }),
      ).items,
    enabled,
    staleTime: 60_000,
    refetchInterval: safe ? 60_000 : false,
    refetchIntervalInBackground: false,
  });
}

export function useAcknowledgeAttention() {
  const { client, apiUrl } = useActivityClient();
  const qc = useQueryClient();
  const mutation = useMutation({
    mutationKey: ["admin", "attention", apiUrl, "acknowledge"],
    retry: false,
    mutationFn: async (key: string): Promise<void> => {
      try {
        unwrapAdminResponse(
          await acknowledgeAdminAttention(key, { client, timeoutMs: ACTIVITY_READ_TIMEOUT_MS }),
        );
      } finally {
        await Promise.all([
          qc.invalidateQueries({ queryKey: ["admin", "attention", apiUrl] }),
          qc.invalidateQueries({ queryKey: ["admin", "overview", apiUrl] }),
        ]);
      }
    },
  });
  const { reset } = mutation;
  const previousClient = useRef(client);
  useEffect(() => {
    if (previousClient.current !== client) {
      previousClient.current = client;
      reset();
    }
  }, [client, reset]);
  return mutation;
}
