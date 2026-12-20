"use client";

import { type QueryClient, type QueryKey, useQueryClient } from "@tanstack/react-query";
import { useCallback, useState, useSyncExternalStore } from "react";

class CachedQuerySnapshot<T> {
  private items: (T | undefined)[] = [];

  read(queryClient: QueryClient, keys: readonly QueryKey[]): (T | undefined)[] {
    const next = keys.map((key) => queryClient.getQueryData<T>(key));
    if (
      this.items.length === next.length &&
      this.items.every((item, index) => Object.is(item, next[index]))
    ) {
      return this.items;
    }
    this.items = next;
    return next;
  }
}

/**
 * The cached data under each key, without fetching or observing it. The
 * component re-renders when any of them is written or dropped.
 */
export function useCachedQueryData<T>(keys: readonly QueryKey[]): (T | undefined)[] {
  const queryClient = useQueryClient();
  const cache = queryClient.getQueryCache();
  const [snapshot] = useState(() => new CachedQuerySnapshot<T>());
  // Only a write or a removal changes cached data. Other events, such as a
  // query created while another component renders, must not update this one
  // during that render.
  const subscribe = useCallback(
    (onChange: () => void) =>
      cache.subscribe((event) => {
        if (
          event.type === "removed" ||
          (event.type === "updated" && event.action.type === "success")
        )
          onChange();
      }),
    [cache],
  );
  const getSnapshot = () => snapshot.read(queryClient, keys);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
