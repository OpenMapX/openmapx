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
import { useAdminDraftCount } from "@/lib/admin/AdminDraftProvider";

const OPEN_FORM =
  '[role="dialog"] form, [role="dialog"] input, [role="dialog"] textarea, [role="dialog"] select';
function canRefresh() {
  return (
    document.visibilityState !== "hidden" &&
    ![...document.querySelectorAll(OPEN_FORM)].some((form) => !form.closest('[aria-hidden="true"]'))
  );
}
function subscribeReadSafety(notify: () => void) {
  document.addEventListener("visibilitychange", notify);
  const observer = new MutationObserver(notify);
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["role", "aria-hidden"],
  });
  return () => {
    document.removeEventListener("visibilitychange", notify);
    observer.disconnect();
  };
}
const serverCanRefresh = () => false;

export function useAttentionReadEnabled() {
  const safe = useSyncExternalStore(subscribeReadSafety, canRefresh, serverCanRefresh);
  const drafts = useAdminDraftCount();
  return safe && drafts === 0;
}

/** One cache per API origin for the header and navigation. Never refresh beneath an open form. */
export function useAttentionItems({ enabled = true }: { enabled?: boolean } = {}) {
  const { client, apiUrl } = useActivityClient();
  const safe = useAttentionReadEnabled();
  return useQuery({
    queryKey: ["admin", "attention", apiUrl],
    queryFn: async ({ signal }) =>
      unwrapAdminResponse(
        await listAdminAttention({ client, signal, timeoutMs: ACTIVITY_READ_TIMEOUT_MS }),
      ).items,
    enabled: enabled && safe,
    staleTime: 60_000,
    refetchInterval: 60_000,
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
      unwrapAdminResponse(
        await acknowledgeAdminAttention(key, { client, timeoutMs: ACTIVITY_READ_TIMEOUT_MS }),
      );
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["admin", "attention", apiUrl] }),
        qc.invalidateQueries({ queryKey: ["admin", "overview", apiUrl] }),
      ]);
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
