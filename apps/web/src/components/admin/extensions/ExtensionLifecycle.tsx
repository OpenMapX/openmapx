"use client";

import Alert from "@mui/material/Alert";
import AlertTitle from "@mui/material/AlertTitle";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Checkbox from "@mui/material/Checkbox";
import CircularProgress from "@mui/material/CircularProgress";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import FormControlLabel from "@mui/material/FormControlLabel";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import type { AdminActivityJobDetail } from "@openmapx/core/api-contracts";
import { useQueries } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useCallback, useRef, useState } from "react";
import {
  activityJobQueryOptions,
  hasUnresolvedJobObservation,
  useActivityClient,
} from "@/components/admin/activity/activityQueries";
import Dialog from "@/components/ui/Dialog";
import type { LifecycleRefusal, RefusedAdvisory } from "./extensionRefusal";

/** The changes this page queues for an installed extension, or for the data one left behind. */
export type LifecycleKind = "enable" | "disable" | "remove" | "purge";

const TERMINAL_JOB = new Set(["succeeded", "failed", "cancelled"]);

type Notice =
  | {
      id: number;
      type: "job";
      kind: LifecycleKind;
      extensionId: string;
      name: string;
      jobId: string;
      /** The uninstall's data choice. */
      data?: "keep" | "remove";
    }
  | {
      id: number;
      type: "refusal";
      kind: LifecycleKind | "prereleases";
      extensionId: string;
      name: string;
      refusal: Exclude<LifecycleRefusal, { kind: "advisory" }>;
    };

/** A followed job in the words a notice shows it. */
type JobState =
  | { status: "running" }
  | { status: "succeeded" }
  | { status: "unobservable" }
  | { status: "failed"; message: string | null };

function jobState(job: AdminActivityJobDetail | undefined, unreadable: boolean): JobState {
  if (!job) return { status: unreadable ? "unobservable" : "running" };
  if (!TERMINAL_JOB.has(job.status) || hasUnresolvedJobObservation(job.result))
    return { status: "running" };
  if (job.status === "succeeded") return { status: "succeeded" };
  return { status: "failed", message: job.error };
}

/**
 * The jobs this page queued for installed extensions and the refusals it was
 * given, as notices; a row is busy while a job for it runs.
 */
export function useLifecycleNotices() {
  const { client, apiUrl } = useActivityClient();
  const [notices, setNotices] = useState<Notice[]>([]);
  const next = useRef(0);
  const jobs = notices.filter((notice) => notice.type === "job");
  const results = useQueries({
    queries: jobs.map((notice) => ({
      ...activityJobQueryOptions(client, apiUrl, notice.jobId, "application"),
      refetchInterval: (query: { state: { data?: AdminActivityJobDetail } }) =>
        query.state.data &&
        TERMINAL_JOB.has(query.state.data.status) &&
        !hasUnresolvedJobObservation(query.state.data.result)
          ? false
          : 1000,
    })),
  });
  const states = new Map(
    jobs.map((notice, index) => [
      notice.id,
      jobState(results[index]?.data, results[index]?.isError ?? false),
    ]),
  );
  const follow = useCallback(
    (job: Omit<Extract<Notice, { type: "job" }>, "id" | "type">) =>
      setNotices((current) => [
        // A newer change of the same extension replaces what was said about it.
        ...current.filter((notice) => notice.extensionId !== job.extensionId),
        { ...job, id: next.current++, type: "job" },
      ]),
    [],
  );
  const refuse = useCallback(
    (
      kind: LifecycleKind | "prereleases",
      extensionId: string,
      name: string,
      refusal: Exclude<LifecycleRefusal, { kind: "advisory" }>,
    ) =>
      setNotices((current) => [
        ...current.filter((notice) => notice.extensionId !== extensionId),
        { id: next.current++, type: "refusal", kind, extensionId, name, refusal },
      ]),
    [],
  );
  const dismiss = useCallback(
    (id: number) => setNotices((current) => current.filter((notice) => notice.id !== id)),
    [],
  );
  const working = (extensionId: string) =>
    jobs.some(
      (notice) => notice.extensionId === extensionId && states.get(notice.id)?.status === "running",
    );
  return { notices, states, follow, refuse, dismiss, working };
}

/**
 * The outcome of each queued change and each refusal, in a live region, so a
 * screen reader hears it without moving focus.
 */
export function LifecycleNotices({
  notices,
  states,
  retainedIds,
  onDismiss,
}: {
  notices: readonly Notice[];
  states: ReadonlyMap<number, JobState>;
  retainedIds: ReadonlySet<string>;
  onDismiss: (id: number) => void;
}) {
  const t = useTranslations("adminExtensions");
  return (
    <Box
      component="section"
      aria-label={t("lifecycleJobs")}
      aria-live="polite"
      sx={{ display: "flex", flexDirection: "column", gap: 1, mb: notices.length > 0 ? 2 : 0 }}
    >
      {notices.map((notice) => {
        const dismiss = (
          <Button color="inherit" size="small" onClick={() => onDismiss(notice.id)}>
            {t("dismiss")}
          </Button>
        );
        if (notice.type === "refusal")
          return (
            <Alert key={notice.id} severity="error" action={dismiss}>
              <AlertTitle>
                {t("lifecycleRefusedTitle", { kind: notice.kind, name: notice.name })}
              </AlertTitle>
              <RefusalText refusal={notice.refusal} />
            </Alert>
          );
        const state = states.get(notice.id) ?? { status: "running" };
        const values = { kind: notice.kind, name: notice.name };
        if (state.status === "running")
          return (
            <Alert
              key={notice.id}
              severity="info"
              icon={<CircularProgress size={18} aria-hidden />}
            >
              {t("lifecycleJobRunning", values)}
            </Alert>
          );
        if (state.status === "succeeded")
          return (
            <Alert key={notice.id} severity="success" action={dismiss}>
              {t("lifecycleJobSucceeded", values)}
            </Alert>
          );
        if (state.status === "unobservable")
          return (
            <Alert key={notice.id} severity="warning" action={dismiss}>
              {t("unableToObserveTheOperation")}
            </Alert>
          );
        return (
          <Alert key={notice.id} severity="error" action={dismiss}>
            <AlertTitle>{t("lifecycleJobFailed", values)}</AlertTitle>
            {state.message && (
              <Typography variant="body2" sx={{ overflowWrap: "anywhere" }}>
                {state.message}
              </Typography>
            )}
            {(notice.kind === "purge" || notice.data === "remove") &&
              retainedIds.has(notice.extensionId) && (
                <Typography variant="body2" sx={{ mt: 0.5 }}>
                  {t("removeDataFailedKept")}
                </Typography>
              )}
          </Alert>
        );
      })}
    </Box>
  );
}

function RefusalText({ refusal }: { refusal: Exclude<LifecycleRefusal, { kind: "advisory" }> }) {
  const t = useTranslations("adminExtensions");
  if (refusal.kind === "known") return <>{t(refusal.message)}</>;
  if (refusal.kind === "pendingErasures")
    return <>{t("keepDataBlocked", { count: refusal.count })}</>;
  return refusal.detail ? (
    <Typography variant="body2" sx={{ overflowWrap: "anywhere" }}>
      {refusal.detail}
    </Typography>
  ) : null;
}

/** The advisory's text and the versions it covers, as the platform words the bound. */
export function AdvisoryText({
  reason,
  maxVersion,
}: {
  reason: string;
  maxVersion: string | null;
}) {
  const t = useTranslations("adminExtensions");
  return (
    <>
      <Typography variant="body2" sx={{ overflowWrap: "anywhere" }}>
        {t("securityAdvisory", { advisory: reason })}
      </Typography>
      <Typography variant="body2">
        {maxVersion === null ? t("advisoryBoundAll") : t("advisoryBoundVersion", { maxVersion })}
      </Typography>
    </>
  );
}

/**
 * Enabling under a critical advisory: the advisory the platform named, and an
 * acknowledgement of exactly it. A changed advisory replaces the one shown
 * and needs its own acknowledgement.
 */
export function AdvisoryAcknowledgementDialog({
  name,
  advisory,
  changed,
  acknowledgedEarlier = false,
  busy,
  onConfirm,
  onClose,
}: {
  name: string;
  advisory: RefusedAdvisory | null;
  changed: boolean;
  acknowledgedEarlier?: boolean;
  busy: boolean;
  onConfirm: (key: string) => void;
  onClose: () => void;
}) {
  const t = useTranslations("adminExtensions");
  const tCommon = useTranslations("common");
  // The last advisory stays rendered while the dialog fades out.
  const last = useRef(advisory);
  if (advisory) last.current = advisory;
  const shown = advisory ?? last.current;
  const [acknowledgedKey, setAcknowledgedKey] = useState<string | null>(null);
  const acknowledged = shown !== null && acknowledgedKey === shown.key;
  return (
    <Dialog open={advisory !== null} onClose={busy ? undefined : onClose} fullWidth maxWidth="sm">
      <DialogTitle>{t("advisoryDialogTitle", { name })}</DialogTitle>
      <DialogContent>
        {shown && (
          <Stack sx={{ gap: 2 }}>
            {changed && (
              <Alert severity="warning" role="alert">
                {t("advisoryChanged")}
              </Alert>
            )}
            <Alert severity="error" variant="outlined">
              <AdvisoryText reason={shown.reason} maxVersion={shown.maxVersion} />
            </Alert>
            {acknowledgedEarlier ? (
              <Typography variant="body2">{t("advisoryEarlierConfirmation", { name })}</Typography>
            ) : (
              <FormControlLabel
                sx={{ alignItems: "flex-start" }}
                control={
                  <Checkbox
                    checked={acknowledged}
                    onChange={(event) =>
                      setAcknowledgedKey(event.target.checked ? shown.key : null)
                    }
                    sx={{ pt: 0.25 }}
                  />
                }
                label={<Typography variant="body2">{t("acknowledgeAdvisory")}</Typography>}
              />
            )}
          </Stack>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>
          {tCommon("cancel")}
        </Button>
        <Button
          variant="contained"
          color="warning"
          disabled={(!acknowledgedEarlier && !acknowledged) || busy}
          onClick={() => {
            if (shown && (acknowledgedEarlier || acknowledged) && !busy) onConfirm(shown.key);
          }}
        >
          {t("enableAnyway")}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
