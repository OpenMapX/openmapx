"use client";

import { useEffect } from "react";
import { clientLog } from "@/lib/clientLog";

/** Logs a caught section render failure once per distinct error object. */
export function useLogSectionError(error: unknown): void {
  useEffect(() => {
    clientLog.error("[section] render failed", error);
  }, [error]);
}
