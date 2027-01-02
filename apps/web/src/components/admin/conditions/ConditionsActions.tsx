"use client";

import Alert from "@mui/material/Alert";
import AlertTitle from "@mui/material/AlertTitle";
import Stack from "@mui/material/Stack";
import type { ConditionsDecision, ConditionsPreviewBody } from "@openmapx/core/api-contracts";
import { useTranslations } from "next-intl";
import { createContext, type ReactNode, useCallback, useContext, useMemo, useState } from "react";
import {
  type LostAnswer,
  UnresolvedConditionsWrite,
  useConditionsAction,
} from "@/lib/admin/conditionsAdmin";
import { useAdminToast } from "../shared/AdminToast";
import { ChangeReviewDialog } from "./ChangeReviewDialog";
import { decisionReasons } from "./conditionsDecision";
import { LostAnswerAlert } from "./LostAnswer";
import { type ConditionsActionRequest, ReasonDialog } from "./ReasonDialog";

/** What a dialog was closed on before anybody knew what came of it. */
interface OpenAttempt {
  title: string;
  lost: LostAnswer;
}
interface ConditionsActions {
  /** Shows what a change comes to and applies exactly that. */
  review: (title: string, body: ConditionsPreviewBody) => void;
  /** Asks for a reason and runs an action that needs no preview. */
  act: (request: ConditionsActionRequest) => void;
  /** Keeps an attempt in sight whose dialog closes while its outcome is unknown. */
  leave: (title: string, lost: LostAnswer | null) => void;
}
const ActionsContext = createContext<ConditionsActions | null>(null);

const SEVERITY = { committed: "success", restricted: "warning", refused: "error" } as const;

/** One attempt without a known outcome, until the administrator has found out and read it. */
function LeftAttempt({ attempt, onDone }: { attempt: OpenAttempt; onDone: () => void }) {
  const t = useTranslations("adminConditions");
  const { lost, pending, error, lookUp } = useConditionsAction(attempt.lost);
  const [decision, setDecision] = useState<ConditionsDecision | null>(null);
  if (decision)
    return (
      <Alert severity={SEVERITY[decision.outcome]} onClose={onDone}>
        <AlertTitle>{attempt.title}</AlertTitle>
        {t("review.outcome", {
          outcome: decision.outcome,
          revision: String(decision.revision ?? ""),
        })}
        {decisionReasons(decision, t).map((reason) => (
          <div key={reason}>{reason}</div>
        ))}
      </Alert>
    );
  return lost ? (
    <LostAnswerAlert
      lost={lost}
      title={attempt.title}
      pending={pending}
      failed={error !== null}
      onLookUp={() => void lookUp(setDecision)}
      onClose={onDone}
    />
  ) : null;
}

/** One review and one question at a time, whichever part of the page asks. */
export function ConditionsActionsProvider({ children }: { children: ReactNode }) {
  const showToast = useAdminToast();
  const [review, setReview] = useState<{
    id: number;
    title: string;
    body: ConditionsPreviewBody;
  } | null>(null);
  const [action, setAction] = useState<ConditionsActionRequest | null>(null);
  const [left, setLeft] = useState<readonly OpenAttempt[]>([]);
  const forget = useCallback(
    (key: string) => setLeft((all) => all.filter(({ lost }) => lost.key !== key)),
    [],
  );
  const leave = useCallback<ConditionsActions["leave"]>(
    (title, lost) => {
      if (!lost) return;
      forget(lost.key);
      setLeft((all) => [...all, { title, lost }]);
    },
    [forget],
  );
  const actions = useMemo<ConditionsActions>(
    () => ({
      review: (title, body) =>
        !left.length && setReview((current) => ({ id: (current?.id ?? 0) + 1, title, body })),
      act: (request) => {
        if (!left.length) setAction(request);
      },
      leave,
    }),
    [leave, left.length],
  );
  return (
    <ActionsContext.Provider value={actions}>
      {left.length > 0 && (
        <Stack sx={{ gap: 1 }}>
          {left.map((attempt) => (
            <LeftAttempt
              key={attempt.lost.key}
              attempt={attempt}
              onDone={() => forget(attempt.lost.key)}
            />
          ))}
        </Stack>
      )}
      <UnresolvedConditionsWrite.Provider value={left.length > 0}>
        {children}
      </UnresolvedConditionsWrite.Provider>
      {review && (
        <ChangeReviewDialog
          key={review.id}
          title={review.title}
          body={review.body}
          onClose={(lost) => {
            leave(review.title, lost);
            setReview(null);
          }}
        />
      )}
      {action && (
        <ReasonDialog
          request={action}
          onClose={(lost) => {
            leave(action.title, lost);
            setAction(null);
          }}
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
