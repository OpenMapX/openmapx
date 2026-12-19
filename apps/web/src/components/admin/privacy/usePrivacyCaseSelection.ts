"use client";

import { useEffect, useRef, useState } from "react";

export function usePrivacyCaseSelection(
  actorId: string,
  caseId: string | null,
  firstRequestId: string | undefined,
  queueLoaded: boolean,
  selectInitialCase: (id: string) => void,
): { ready: boolean; selected: string | null } {
  const initialized = useRef(false);
  const selectInitialCaseRef = useRef(selectInitialCase);
  selectInitialCaseRef.current = selectInitialCase;
  const [ready, setReady] = useState(false);
  const [previous, setPrevious] = useState<string | null>(null);

  useEffect(() => {
    if (initialized.current || !actorId) return;
    if (!caseId) {
      if (!queueLoaded) return;
      if (firstRequestId) selectInitialCaseRef.current(firstRequestId);
    }
    initialized.current = true;
    setReady(true);
  }, [caseId, firstRequestId, queueLoaded, actorId]);

  if (ready && caseId && previous !== caseId) {
    setPrevious(caseId);
  }

  return { ready, selected: caseId ?? previous };
}
