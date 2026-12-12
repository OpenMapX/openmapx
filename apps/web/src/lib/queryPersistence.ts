"use client";

import {
  type PersistedQueryClientSaveOptions,
  persistQueryClientSave,
} from "@tanstack/react-query-persist-client";
import {
  currentQueryCacheBuster,
  isRecentMapDataCacheEnabled,
  isRecentMapDataQueryKey,
  subscribeRecentMapDataCacheChanges,
} from "./recentMapDataCache";

/** Schedule current-state snapshots before TanStack traverses the cache. */
export function subscribeRecentMapDataPersistence(
  options: PersistedQueryClientSaveOptions,
  initialBuster = currentQueryCacheBuster(),
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  let buster = initialBuster;
  const discard = () => {
    buster = currentQueryCacheBuster();
    options.queryClient.removeQueries({
      predicate: (query) => isRecentMapDataQueryKey(query.queryKey),
    });
    cancel();
  };
  const schedule = () => {
    if (!isRecentMapDataCacheEnabled() || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      // A suspended tab can run its timer before the queued storage event.
      if (buster !== currentQueryCacheBuster()) return discard();
      if (!isRecentMapDataCacheEnabled()) return;
      // Storage is best effort; a failed save must not interrupt query updates.
      void persistQueryClientSave({
        ...options,
        buster,
        // A shared map snapshot must never include paused writes or their inputs.
        dehydrateOptions: { ...options.dehydrateOptions, shouldDehydrateMutation: () => false },
      }).catch(() => {});
    }, 1000);
  };
  const isCacheChange = (type: string) =>
    type === "added" || type === "removed" || type === "updated";
  const unsubscribeQueries = options.queryClient.getQueryCache().subscribe((event) => {
    // Include failed/removed eligible queries so older successful data is erased.
    if (isCacheChange(event.type) && isRecentMapDataQueryKey(event.query.queryKey)) schedule();
  });
  const unsubscribePreference = subscribeRecentMapDataCacheChanges((reason) => {
    cancel();
    if (reason === "clear" || buster !== currentQueryCacheBuster()) discard();
    else schedule();
  });
  // Also capture already-loaded data when enabling persistence or restoring.
  if (buster !== currentQueryCacheBuster()) discard();
  else schedule();
  return () => {
    cancel();
    unsubscribeQueries();
    unsubscribePreference();
  };
}
