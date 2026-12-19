"use client";

import type { AttentionItem } from "@openmapx/core/api-contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";

export function useSyncAttentionCache(
  apiUrl: string,
  attention: readonly AttentionItem[] | undefined,
  dataUpdatedAt: number,
): void {
  const qc = useQueryClient();

  useEffect(() => {
    if (attention) {
      qc.setQueryData(["admin", "attention", apiUrl], attention, {
        updatedAt: dataUpdatedAt,
      });
    }
  }, [qc, apiUrl, attention, dataUpdatedAt]);
}
