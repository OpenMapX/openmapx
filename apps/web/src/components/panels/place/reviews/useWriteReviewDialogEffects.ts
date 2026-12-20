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
    if (!draft) return;
    restoreRef.current(draft);
  }, [open, draftKey]);

  // Closing the dialog clears both mutations. TanStack binds `reset` once per
  // mutation observer, so it is a stable dependency.
  useEffect(() => {
    if (!open) {
      resetSubmit();
      resetUpload();
    }
  }, [open, resetSubmit, resetUpload]);
}
