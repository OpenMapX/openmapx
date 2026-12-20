"use client";

import { useEffect } from "react";
import { focusBackupRetention } from "@/lib/admin/backupRetentionLink";

export function useBackupRetentionHashFocus(ready: boolean): void {
  useEffect(() => {
    if (!ready) return;
    const followLink = () => {
      if (window.location.hash === "#backup-retention") focusBackupRetention();
    };
    followLink();
    window.addEventListener("hashchange", followLink);
    return () => window.removeEventListener("hashchange", followLink);
  }, [ready]);
}
