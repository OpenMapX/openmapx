"use client";

import { useEffect, useRef } from "react";

export function useSnapshotExpiryHandler(snapshotExpired: boolean, onExpired: () => void): void {
  const handledSnapshotExpiry = useRef(false);

  useEffect(() => {
    if (!snapshotExpired) {
      handledSnapshotExpiry.current = false;
      return;
    }
    if (handledSnapshotExpiry.current) return;
    handledSnapshotExpiry.current = true;
    onExpired();
  }, [onExpired, snapshotExpired]);
}
