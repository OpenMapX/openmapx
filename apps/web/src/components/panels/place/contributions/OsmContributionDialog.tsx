"use client";

import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import CircularProgress from "@mui/material/CircularProgress";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import {
  CALLER_SHOWS_ERRORS,
  type OsmContributionContext,
  type OsmContributionErrorCode,
  type OsmContributionLocale,
  OsmContributionRequestError,
  type OsmEditableField,
  type OsmElementRef,
  safeHref,
  useCreateOsmNote,
  useInvalidateAfterContribution,
  useOsmContributionCapabilities,
  useOsmContributionContext,
  usePreviewOsmContribution,
  usePublishOsmContribution,
} from "@openmapx/core";
import { useLocale, useTranslations } from "next-intl";
import { useCallback, useReducer } from "react";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import Dialog from "@/components/ui/Dialog";
import { DialogHeader } from "@/components/ui/DialogHeader";
import {
  mobileFullScreenDialogPaperSx,
  useFullScreenOnMobile,
} from "@/integration-api/runtime/useFullScreenOnMobile";
import { OsmContributionChooser } from "./OsmContributionChooser";
import { OsmContributionForm } from "./OsmContributionForm";
import { OSM_CONTRIBUTE_CALLBACK_PARAM, OsmContributionGate } from "./OsmContributionGate";
import { OsmContributionReview } from "./OsmContributionReview";
import { OsmContributionSuccess } from "./OsmContributionSuccess";
import { OsmNoteForm } from "./OsmNoteForm";
import type { OsmDraft } from "./osmContributionDraft";
import {
  hasDraftErrors,
  initialOsmContributionState,
  isDraftComplete,
  isDraftDirty,
  osmContributionReducer,
  selectedChanges,
} from "./osmContributionDraft";

const ERROR_KEY: Record<OsmContributionErrorCode, string> = {
  FEATURE_DISABLED: "errorFeatureDisabled",
  DIRECT_EDITING_DISABLED: "errorDirectEditingDisabled",
  OSM_ACCOUNT_NOT_LINKED: "errorAccountNotLinked",
  OSM_REAUTHORIZATION_REQUIRED: "errorReauthorizationRequired",
  CONTRIBUTOR_TERMS_REQUIRED: "errorContributorTerms",
  OSM_ACCOUNT_BLOCKED: "errorAccountBlocked",
  ELEMENT_NOT_FOUND: "errorElementNotFound",
  ELEMENT_DELETED: "errorElementDeleted",
  ELEMENT_NOT_ELIGIBLE: "errorElementNotEligible",
  FIELD_NOT_EDITABLE: "errorFieldNotEditable",
  INVALID_CHANGE: "errorInvalidChange",
  EMPTY_CHANGE: "errorEmptyChange",
  VERSION_CONFLICT: "errorVersionConflict",
  SUBMISSION_IN_PROGRESS: "errorSubmissionInProgress",
  RATE_LIMITED: "errorRateLimited",
  AMBIGUOUS_RESULT: "errorAmbiguousResult",
  OSM_UNAVAILABLE: "errorOsmUnavailable",
  UPSTREAM_INVALID: "errorUpstreamInvalid",
};

/** Consume the OAuth reopen marker without leaving it in the address bar. */
export function consumeContributeCallbackMarker(): boolean {
  if (typeof window === "undefined") return false;
  const url = new URL(window.location.href);
  if (url.searchParams.get(OSM_CONTRIBUTE_CALLBACK_PARAM) !== "1") return false;
  url.searchParams.delete(OSM_CONTRIBUTE_CALLBACK_PARAM);
  window.history.replaceState(window.history.state, "", url.toString());
  return true;
}

interface Props {
  open: boolean;
  ref_: OsmElementRef;
  onClose: () => void;
}

/**
 * The responsive contribution shell: a dialog on larger screens, a full-screen
 * flow on phones. It owns the transient state machine and the network calls,
 * and passes nothing but live server data into the editing components.
 */
export function OsmContributionDialog({ open, ref_, onClose }: Props) {
  const t = useTranslations("osmContributions");
  const tCommon = useTranslations("common");
  const locale = useLocale() as OsmContributionLocale;
  const fullScreen = useFullScreenOnMobile();
  const [state, dispatch] = useReducer(osmContributionReducer, initialOsmContributionState);

  const capabilities = useOsmContributionCapabilities(open);
  const context = useOsmContributionContext(ref_, locale, open);
  const preview = usePreviewOsmContribution(CALLER_SHOWS_ERRORS);
  const publish = usePublishOsmContribution(CALLER_SHOWS_ERRORS);
  const createNote = useCreateOsmNote(CALLER_SHOWS_ERRORS);
  const invalidate = useInvalidateAfterContribution();

  const account = capabilities.data;
  const accountReady =
    account?.enabled === true &&
    account.linked &&
    account.contributorTermsAgreed &&
    !account.activeBlock;
  const canEdit = accountReady && account.canWriteApi && account.directEditingEnabled;
  const canNote = accountReady && account.canWriteNotes;
  const canContribute = canEdit || canNote;
  // While this reads the element, `data` may still be the copy of an earlier visit.
  const contextSettled = context.fetchStatus === "idle";

  /**
   * When direct editing is switched off or unauthorized but notes are still
   * permitted, the flow opens on the note path rather than dead-ending: the
   * design keeps the note and advanced-editor handoffs available wherever
   * their own permissions allow. With direct editing switched off, an account
   * that cannot write notes yet is gated on the note scope, never on write_api.
   */
  const gateIntent =
    account?.directEditingEnabled === false || (!canEdit && canNote) ? "note" : "edit";

  if (open) {
    if (state.step === "closed") {
      dispatch({ type: "open", intent: gateIntent });
    } else if (state.step === "gate") {
      if (state.intent !== gateIntent) {
        dispatch({ type: "open", intent: gateIntent });
      } else if (context.isSuccess && contextSettled && canContribute) {
        dispatch({ type: "contextLoaded", context: context.data });
      }
    }
  }

  const close = useCallback(() => {
    invalidate(ref_);
    dispatch({ type: "reset" });
    onClose();
  }, [invalidate, onClose, ref_]);

  const requestClose = () => {
    if ((state.step === "edit" || state.step === "conflict") && isDraftDirty(state.draft)) {
      dispatch({ type: "requestClose" });
      return;
    }
    close();
  };

  /** The record changed upstream: show the differences instead of a plain error. */
  const showConflict = (error: unknown): boolean => {
    if (
      !(error instanceof OsmContributionRequestError) ||
      error.code !== "VERSION_CONFLICT" ||
      !error.context
    ) {
      return false;
    }
    dispatch({ type: "conflict", latest: error.context });
    return true;
  };

  /**
   * Ask the server to rebuild the diff. The context and draft are passed
   * explicitly because a conflict adoption previews against the *latest*
   * context, which this render's `state` does not yet hold.
   */
  const requestPreview = async (
    forContext: OsmContributionContext,
    draft: OsmDraft,
    submissionId: string,
  ) => {
    // The failure of an earlier publish says nothing about the new review.
    publish.reset();
    try {
      const result = await preview.mutateAsync({
        ref: forContext.ref,
        baseVersion: forContext.version,
        changes: selectedChanges(draft),
        locale,
        idempotencyKey: submissionId,
      });
      dispatch({ type: "previewLoaded", preview: result });
    } catch (error) {
      if (!showConflict(error)) dispatch({ type: "previewFailed" });
    }
  };

  const runPreview = async () => {
    if (state.step !== "edit" && state.step !== "review") return;
    const submissionId = crypto.randomUUID();
    dispatch({ type: "requestReview", submissionId });
    await requestPreview(state.context, state.draft, submissionId);
  };

  const runPublish = async () => {
    if (state.step !== "review" || !isDraftComplete(state.draft)) return;
    // A previous attempt failed. Reusing its id would make the server replay
    // that attempt instead of publishing, so mint a fresh one for this retry;
    // the reducer applies it before the publish transition it gates.
    const submissionId = state.needsNewSubmissionId ? crypto.randomUUID() : state.submissionId;
    if (state.needsNewSubmissionId) {
      dispatch({ type: "newSubmissionId", submissionId });
    }
    dispatch({ type: "publish" });
    try {
      const result = await publish.mutateAsync({
        ref: state.context.ref,
        baseVersion: state.context.version,
        changes: selectedChanges(state.draft),
        locale,
        idempotencyKey: submissionId,
        evidence: state.draft.evidence,
        reviewRequested: state.draft.reviewRequested,
        comment: state.draft.comment.trim(),
      });
      dispatch({ type: "published", result });
    } catch (error) {
      if (!showConflict(error)) dispatch({ type: "publishFailed" });
    }
  };

  const runNote = async () => {
    if (state.step !== "note") return;
    const text = state.note.text.trim();
    // An earlier attempt may have posted this text without its answer arriving.
    // Under the same id the server recognises it and does not post it again.
    const submissionId = state.note.attempts.get(text) ?? crypto.randomUUID();
    dispatch({ type: "submitNote", submissionId });
    try {
      const result = await createNote.mutateAsync({
        ref: state.context.ref,
        text,
        idempotencyKey: submissionId,
      });
      dispatch({ type: "noteCreated", result });
    } catch {
      dispatch({ type: "noteFailed" });
    }
  };

  const adoptLatest = async () => {
    if (state.step !== "conflict") return;
    // Adopting is always followed by a fresh preview and an explicit publish;
    // a conflict can never reach OpenStreetMap on its own.
    const adopt = { type: "adoptLatest", submissionId: crypto.randomUUID() } as const;
    dispatch(adopt);
    // The preview that found the conflict says nothing about the latest data.
    preview.reset();
    // The draft goes back to the form when the latest data no longer allows one of its fields.
    const next = osmContributionReducer(state, adopt);
    if (next.step === "reviewing") {
      await requestPreview(next.context, next.draft, next.submissionId);
    }
  };

  /**
   * Only the failure that belongs to the step being shown. TanStack keeps a
   * mutation's error until the next `mutate`, so chaining all of them would
   * render a stale publish error on top of a later successful preview.
   */
  const activeError =
    state.step === "review" || state.step === "publishing"
      ? (publish.error ?? preview.error ?? null)
      : state.step === "reviewing" || state.step === "edit"
        ? (preview.error ?? null)
        : state.step === "note"
          ? (createNote.error ?? null)
          : state.step === "gate" && contextSettled
            ? (context.error ?? null)
            : null;

  const title =
    state.step !== "closed" &&
    state.step !== "gate" &&
    "context" in state &&
    state.context.displayName
      ? t("dialogTitleNamed", { name: state.context.displayName })
      : t("dialogTitle");
  const confirmingDiscard = "confirmingDiscard" in state && state.confirmingDiscard;
  const hasActions =
    state.step === "edit" ||
    state.step === "review" ||
    state.step === "publishing" ||
    state.step === "conflict" ||
    state.step === "success";

  return (
    <Dialog
      open={open}
      onClose={requestClose}
      asking={confirmingDiscard}
      fullWidth
      maxWidth="sm"
      fullScreen={fullScreen}
      slotProps={{ paper: { sx: mobileFullScreenDialogPaperSx } }}
    >
      <DialogHeader title={title} onClose={requestClose} />

      <DialogContent dividers sx={hasActions ? undefined : { borderBottom: "none" }}>
        {activeError && <ErrorNotice error={activeError} note={state.step === "note"} />}

        {state.step === "gate" && (
          <OsmContributionGate
            intent={state.intent}
            capabilities={capabilities.data}
            isLoading={
              capabilities.isPending || context.isPending || (canContribute && !contextSettled)
            }
            isError={capabilities.isError}
            hasUnsentInput={false}
            onRetry={() => capabilities.refetch()}
          />
        )}

        {state.step === "gate" && canContribute && activeError && (
          <Button variant="outlined" fullWidth onClick={() => void context.refetch()}>
            {tCommon("retry")}
          </Button>
        )}

        {state.step === "edit" && (
          <Stack spacing={3}>
            <OsmContributionChooser
              context={state.context}
              selected={state.draft.selected}
              onToggleField={(field) =>
                dispatch(
                  state.draft.selected.includes(field)
                    ? { type: "deselectField", field }
                    : { type: "selectField", field },
                )
              }
              onOpenNote={() => dispatch({ type: "openNote" })}
            />
            {state.draft.selected.length > 0 && (
              <OsmContributionForm
                context={state.context}
                draft={state.draft}
                locale={locale}
                dispatch={dispatch}
              />
            )}
          </Stack>
        )}

        {state.step === "reviewing" && (
          <Stack spacing={2} sx={{ py: 4, alignItems: "center" }}>
            <CircularProgress size={28} aria-hidden />
            <Typography variant="body2" sx={{ color: "text.secondary" }}>
              {t("reviewLoading")}
            </Typography>
          </Stack>
        )}

        {(state.step === "review" || state.step === "publishing") && (
          <OsmContributionReview
            preview={state.preview}
            draft={state.draft}
            accountName={capabilities.data?.account?.displayName}
            dispatch={dispatch}
          />
        )}

        {state.step === "conflict" && (
          <Stack spacing={2}>
            <Typography variant="subtitle1">{t("conflictTitle")}</Typography>
            <Typography variant="body2" sx={{ color: "text.secondary" }}>
              {t("conflictBody")}
            </Typography>
            <ConflictDiff previous={state.previous} latest={state.latest} />
          </Stack>
        )}

        {state.step === "note" && (
          <OsmNoteForm
            context={state.context}
            note={state.note}
            onChange={(text) => dispatch({ type: "setNoteText", text })}
            onSubmit={() => void runNote()}
          />
        )}

        {state.step === "success" && <OsmContributionSuccess result={state.result} />}
      </DialogContent>

      {hasActions && (
        <DialogActions sx={{ position: "sticky", bottom: 0, bgcolor: "background.paper" }}>
          {state.step === "edit" && (
            <Button
              variant="contained"
              disabled={selectedChanges(state.draft).length === 0 || hasDraftErrors(state.draft)}
              onClick={() => void runPreview()}
            >
              {t("reviewAction")}
            </Button>
          )}

          {(state.step === "review" || state.step === "publishing") && (
            <>
              <Button onClick={() => dispatch({ type: "backToEdit" })}>{t("back")}</Button>
              <Button
                variant="contained"
                disabled={state.step === "publishing" || !isDraftComplete(state.draft)}
                onClick={() => void runPublish()}
              >
                {state.step === "publishing" ? t("publishing") : t("publish")}
              </Button>
            </>
          )}

          {state.step === "conflict" && (
            <Button variant="contained" onClick={() => void adoptLatest()}>
              {t("conflictAdopt")}
            </Button>
          )}

          {state.step === "success" && (
            <Button variant="contained" onClick={close}>
              {t("successDone")}
            </Button>
          )}
        </DialogActions>
      )}

      <ConfirmDialog
        open={confirmingDiscard}
        title={t("discardTitle")}
        message={t("discardBody")}
        cancelLabel={t("discardKeep")}
        confirmLabel={t("discardConfirm")}
        confirmColor="error"
        onCancel={() => dispatch({ type: "cancelDiscard" })}
        onConfirm={close}
      />
    </Dialog>
  );
}

/** Renders only a translated code — never the payload's own text. */
function ErrorNotice({ error, note }: { error: OsmContributionRequestError; note: boolean }) {
  const t = useTranslations("osmContributions");
  const key =
    note && error.code === "AMBIGUOUS_RESULT"
      ? "errorNoteUnconfirmed"
      : (ERROR_KEY[error.code] ?? "errorGeneric");
  return (
    <Alert severity="error" sx={{ mb: 2 }}>
      {error.code === "RATE_LIMITED"
        ? t("errorRateLimited", { seconds: error.retryAfterSeconds ?? 60 })
        : t(key)}
      {error.inspect && (
        <Stack spacing={0.5} sx={{ mt: 1 }}>
          {error.inspect.changesetUrl && (
            <a
              href={safeHref(error.inspect.changesetUrl)}
              target="_blank"
              rel="noopener noreferrer"
            >
              {error.inspect.changesetUrl}
            </a>
          )}
          {error.inspect.elementUrl && (
            <a href={safeHref(error.inspect.elementUrl)} target="_blank" rel="noopener noreferrer">
              {error.inspect.elementUrl}
            </a>
          )}
        </Stack>
      )}
    </Alert>
  );
}

/** Shows what changed upstream between the two live contexts. */
function ConflictDiff({
  previous,
  latest,
}: {
  previous: OsmContributionContext;
  latest: OsmContributionContext;
}) {
  const t = useTranslations("osmContributions");
  const rows = latest.fields.flatMap((field) => {
    const before = previous.fields.find((candidate) => candidate.field === field.field);
    const beforeValue = fieldValueOf(before);
    const afterValue = fieldValueOf(field);
    if (beforeValue === afterValue) return [];
    return [{ label: field.label, before: beforeValue, after: afterValue }];
  });

  if (rows.length === 0) return null;

  return (
    <Stack spacing={1}>
      {rows.map((row) => (
        <Box key={row.label}>
          <Typography variant="body2" sx={{ color: "text.secondary" }}>
            {row.label}
          </Typography>
          <Typography variant="body2">
            {t("conflictBefore")}: {row.before ?? t("reviewNotSet")}
          </Typography>
          <Typography variant="body2">
            {t("conflictNow")}: {row.after ?? t("reviewNotSet")}
          </Typography>
        </Box>
      ))}
    </Stack>
  );
}

function fieldValueOf(field: OsmEditableField | undefined): string | null {
  if (!field) return null;
  switch (field.kind) {
    case "text":
    case "choice":
      return field.currentValue;
    case "category":
      return field.currentPresetName;
    default:
      return field.entries.map((entry) => entry.currentValue).join(", ") || null;
  }
}
