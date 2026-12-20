"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";

const TERMINAL_STATUSES = new Set(["succeeded", "failed", "cancelled"]);

export function useDiagnosticsJobCompletion(options: {
  activeId: string | undefined;
  job: { status: string; error: string | null } | undefined;
  apiUrl: string;
  onSettled: (outcome: { status: string; error: string | null }) => void;
}): void {
  const { activeId, job, apiUrl, onSettled } = options;
  const queryClient = useQueryClient();
  const onSettledRef = useRef(onSettled);
  onSettledRef.current = onSettled;

  useEffect(() => {
    if (!activeId || !job || !TERMINAL_STATUSES.has(job.status)) return;
    onSettledRef.current({ status: job.status, error: job.error });
    void queryClient.invalidateQueries({ queryKey: ["admin", "system", "health", apiUrl] });
  }, [activeId, job, queryClient, apiUrl]);
}
