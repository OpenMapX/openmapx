"use client";

import { type RefObject, useEffect } from "react";

export interface PendingAttentionAck {
  key: string;
  index: number;
}

/**
 * The pressed button unmounts once its row leaves the waiting list; focus
 * then moves to the row now in its place, or to the list.
 */
export function useAttentionFocus(
  listRef: RefObject<HTMLDivElement | null>,
  acknowledging: RefObject<PendingAttentionAck | null>,
  waitingKeys: string,
): void {
  useEffect(() => {
    const pending = acknowledging.current;
    const list = listRef.current;
    if (!pending || !list) return;
    const keys = waitingKeys === "" ? [] : waitingKeys.split("\n");
    if (keys.includes(pending.key)) return;
    acknowledging.current = null;
    const active = document.activeElement;
    if (active && active !== document.body && !active.contains(list)) return;
    const nextKey = keys[Math.min(pending.index, keys.length - 1)];
    const next = [...list.querySelectorAll<HTMLElement>("[data-attention-key]")].find(
      (row) => row.dataset.attentionKey === nextKey,
    );
    (next ?? list).focus();
  }, [waitingKeys, listRef, acknowledging]);
}
