"use client";

import type { ConditionsPreviewBody } from "@openmapx/core/api-contracts";
import { createContext, type ReactNode, useContext, useMemo, useState } from "react";
import { useAdminToast } from "../shared/AdminToast";
import { ChangeReviewDialog } from "./ChangeReviewDialog";
import { type ConditionsActionRequest, ReasonDialog } from "./ReasonDialog";

interface ConditionsActions {
  /** Shows what a change comes to and applies exactly that. */
  review: (title: string, body: ConditionsPreviewBody) => void;
  /** Asks for a reason and runs an action that needs no preview. */
  act: (request: ConditionsActionRequest) => void;
}
const ActionsContext = createContext<ConditionsActions | null>(null);

/** One review and one question at a time, whichever part of the page asks. */
export function ConditionsActionsProvider({ children }: { children: ReactNode }) {
  const showToast = useAdminToast();
  const [review, setReview] = useState<{
    id: number;
    title: string;
    body: ConditionsPreviewBody;
  } | null>(null);
  const [action, setAction] = useState<ConditionsActionRequest | null>(null);
  const actions = useMemo<ConditionsActions>(
    () => ({
      review: (title, body) =>
        setReview((current) => ({ id: (current?.id ?? 0) + 1, title, body })),
      act: setAction,
    }),
    [],
  );
  return (
    <ActionsContext.Provider value={actions}>
      {children}
      {review && (
        <ChangeReviewDialog
          key={review.id}
          title={review.title}
          body={review.body}
          onClose={() => setReview(null)}
        />
      )}
      {action && (
        <ReasonDialog
          request={action}
          onClose={() => setAction(null)}
          onDone={(message) => showToast(message)}
        />
      )}
    </ActionsContext.Provider>
  );
}

export function useConditionsActions(): ConditionsActions {
  const actions = useContext(ActionsContext);
  if (!actions) throw new Error("ConditionsActionsProvider is missing");
  return actions;
}
