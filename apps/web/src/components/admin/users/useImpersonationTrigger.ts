"use client";

import { useEffect, useEffectEvent, useRef } from "react";

/**
 * Runs a single draft-exit confirmation and starts impersonation once on mount,
 * guarding against StrictMode double-execution and unmounting before the exit
 * prompt resolves.
 */
export function useImpersonationTrigger({
  prompt,
  requestExit,
  onConfirm,
  onCancel,
}: {
  prompt: string;
  requestExit: (message: string) => Promise<boolean>;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const startedRef = useRef(false);
  const mountedRef = useRef(false);
  const runRequestExit = useEffectEvent(requestExit);
  const handleConfirm = useEffectEvent(onConfirm);
  const handleCancel = useEffectEvent(onCancel);

  useEffect(() => {
    mountedRef.current = true;
    if (!startedRef.current) {
      startedRef.current = true;
      void runRequestExit(prompt).then((confirmed) => {
        if (!mountedRef.current) return;
        if (confirmed) handleConfirm();
        else handleCancel();
      });
    }
    return () => {
      mountedRef.current = false;
    };
  }, [prompt]);
}
