"use client";

import { useEffect, useState } from "react";
import { createManagedTimeout } from "@/lib/timers";

/**
 * Triggers a re-render once `Date.now()` reaches `deadline`, re-arming if a
 * wall-clock adjustment causes the monotonic timer to fire early.
 */
export function useDeadlineRefresh(deadline: number | null | undefined): void {
  const [, setRevision] = useState(0);

  useEffect(() => {
    if (deadline == null) return;
    const timer = createManagedTimeout();
    const expire = () => {
      const remaining = deadline - Date.now();
      // A wall-clock correction can make a monotonic timeout fire early.
      if (remaining > 0) timer.schedule(expire, remaining);
      else setRevision((v) => v + 1);
    };
    expire();
    return () => timer.cancel();
  }, [deadline]);
}
