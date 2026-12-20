"use client";

import { useCallback, useEffect, useState } from "react";
import { isStoragePersisted } from "@/lib/persistentStorage";
import { isRecentMapDataCacheEnabled } from "@/lib/recentMapDataCache";

export interface StorageCacheRow {
  cacheName: string;
  label: string;
  bytes: number;
  count: number;
}

export interface StorageInfo {
  total: { used: number; quota: number; percent: number };
  rows: StorageCacheRow[];
}

export function useStorageDialogState(open: boolean, inspectStorage: () => Promise<StorageInfo>) {
  const [info, setInfo] = useState<StorageInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [recentMapDataCacheEnabled, setRecentMapDataCacheEnabledState] = useState(false);
  const [persisted, setPersisted] = useState<boolean | null>(null);

  const refresh = useCallback(async () => {
    setBusy(true);
    try {
      const [storageInfo, isPersisted] = await Promise.all([
        inspectStorage(),
        isStoragePersisted(),
      ]);
      setInfo(storageInfo);
      setPersisted(isPersisted);
    } finally {
      setBusy(false);
    }
  }, [inspectStorage]);

  useEffect(() => {
    if (!open) return;
    setRecentMapDataCacheEnabledState(isRecentMapDataCacheEnabled());
    void refresh();
  }, [open, refresh]);

  return {
    info,
    busy,
    setBusy,
    recentMapDataCacheEnabled,
    setRecentMapDataCacheEnabledState,
    persisted,
    refresh,
  };
}
