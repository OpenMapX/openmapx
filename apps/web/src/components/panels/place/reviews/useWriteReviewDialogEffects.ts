"use client";

import { useEffect, useRef } from "react";
import { type ReviewDraft, takeReviewDraft } from "./reviewDraft";

/**
 * Restores a one-shot sessionStorage review draft when the dialog opens (e.g.
 * after an OAuth reconnect) and resets mutations when the dialog closes.
 */
export function useWriteReviewDialogEffects({
  open,
  draftKey,
  onRestoreDraft,
  resetSubmit,
  resetUpload,
}: {
  open: boolean;
  draftKey: string;
  onRestoreDraft: (draft: ReviewDraft) => void;
  resetSubmit: () => void;
  resetUpload: () => void;
}) {
  const restoreRef = useRef(onRestoreDraft);
  restoreRef.current = onRestoreDraft;

  useEffect(() => {
    if (!open) return;
    const draft = takeReviewDraft(window.sessionStorage, draftKey);
    if (draft) restoreRef.current(draft);

    // Detach per-call callbacks on close or a change of draft. TanStack binds
    // both reset functions once per observer, so they are stable dependencies.
    return () => {
      resetSubmit();
      resetUpload();
    };
  }, [open, draftKey, resetSubmit, resetUpload]);
}
