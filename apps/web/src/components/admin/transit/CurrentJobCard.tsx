"use client";

import PlayArrowIcon from "@mui/icons-material/PlayArrow";
import RefreshIcon from "@mui/icons-material/Refresh";
import RestartAltIcon from "@mui/icons-material/RestartAlt";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Chip from "@mui/material/Chip";
import LinearProgress from "@mui/material/LinearProgress";
import Paper from "@mui/material/Paper";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import { useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { type ReactNode, useState } from "react";
import { AdminJobLink } from "@/components/admin/activity/AdminJobLink";
import { TransitSyncDialog } from "@/components/admin/services/TransitSyncDialog";
import { useAdminToast } from "@/components/admin/shared/AdminToast";
import { JobStatusChip } from "@/components/admin/shared/JobStatusChip";
import { useJobStageLabel } from "@/components/admin/shared/jobStageLabel";
import { QueryState } from "@/components/ui/QueryState";
import { useEnv } from "@/integration-api/runtime/EnvProvider";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import { adminErrorText } from "@/lib/admin/adminRequestError";
import {
  type TransitStateSummary,
  useRestartMotis,
  useTransitJobDetail,
} from "@/lib/admin/transitHooks";

function durationSecs(startedAtIso: string): number {
  const started = new Date(startedAtIso).getTime();
  if (!Number.isFinite(started)) return 0;
  return Math.max(0, Math.round((Date.now() - started) / 1000));
}

function SummaryMetric({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Stack spacing={0.25}>
      <Typography variant="caption" sx={{ color: "text.secondary" }}>
        {label}
      </Typography>
      {children}
    </Stack>
  );
}

function RunningJobDetail({ jobId }: { jobId: string }) {
  const t = useTranslations("adminTransit");
  const tShared = useTranslations("adminShared");
  const stageLabel = useJobStageLabel();
  const query = useTransitJobDetail(jobId);
  const stages = query.data?.stages ?? [];
  const latest = stages.at(-1);
  return (
    <QueryState query={query} errorMessage={t("failedToLoadJobDetail")}>
      {() => (
        <Stack spacing={1.25}>
          <AdminJobLink id={jobId} source="data-manager" />
          <LinearProgress aria-label={t("jobLabel", { jobId: jobId.slice(0, 8) })} />
          <Stack
            direction="row"
            spacing={2}
            useFlexGap
            sx={{
              flexWrap: "wrap",
            }}
          >
            <Chip
              label={t("jobLabel", { jobId: jobId.slice(0, 8) })}
              size="small"
              variant="outlined"
              sx={{ fontFamily: "monospace" }}
            />
            <Chip
              label={t("stagesRecorded", { count: stages.length })}
              size="small"
              variant="outlined"
            />
            {latest && (
              <JobStatusChip
                status={latest.status}
                label={t("latestStage", {
                  stageLabel: stageLabel(latest.stage),
                  statusLabel: tShared("jobStatusLabel", { status: latest.status }),
                })}
                stage
              />
            )}
          </Stack>
        </Stack>
      )}
    </QueryState>
  );
}

export function CurrentJobCard({ state }: { state: TransitStateSummary }) {
  const t = useTranslations("adminTransit");
  const format = useAdminFormat();
  const showToast = useAdminToast();
  const [syncReview, setSyncReview] = useState(false);
  const [queuedJobId, setQueuedJobId] = useState<string | null>(null);
  const { apiUrl } = useEnv();
  const qc = useQueryClient();
  const restartMutation = useRestartMotis();

  const inflight = state.currentJob;

  const onSync = () => setSyncReview(true);

  const onRestart = () => {
    restartMutation.mutate(undefined, {
      onSuccess: () => showToast(t("motisRestartTriggered"), "success"),
    });
  };

  return (
    <Paper variant="outlined" sx={{ p: 2 }}>
      {syncReview && (
        <TransitSyncDialog
          apiUrl={apiUrl}
          onClose={() => setSyncReview(false)}
          onQueued={(jobId) => {
            setQueuedJobId(jobId);
            setSyncReview(false);
            showToast(t("syncQueued", { jobId: jobId.slice(0, 8) }), "success");
            void qc.invalidateQueries({ queryKey: ["admin", "transit"] });
          }}
        />
      )}

      <Stack
        direction="row"
        spacing={1}
        sx={{
          alignItems: "center",
          mb: 1.5,
        }}
      >
        {inflight ? (
          <RefreshIcon color="primary" fontSize="small" />
        ) : (
          <PlayArrowIcon color="action" fontSize="small" />
        )}
        <Typography component="h2" variant="subtitle1">
          {inflight ? t("syncInProgress") : t("pipelineIdle")}
        </Typography>
        <Box sx={{ flex: 1 }} />
        {!inflight && (
          <Stack direction="row" spacing={1}>
            <Button
              size="small"
              variant="outlined"
              startIcon={<RestartAltIcon fontSize="small" />}
              onClick={onRestart}
              disabled={restartMutation.isPending}
            >
              {t("restartMotis")}
            </Button>
            <Button
              size="small"
              variant="contained"
              startIcon={<PlayArrowIcon fontSize="small" />}
              onClick={onSync}
              disabled={syncReview}
            >
              {t("runSyncNow")}
            </Button>
          </Stack>
        )}
      </Stack>
      {restartMutation.error && (
        <Alert severity="error">
          {adminErrorText(restartMutation.error, t("failedToRestartMotis"))}
        </Alert>
      )}
      {inflight ? (
        <Stack spacing={1}>
          <Typography
            variant="caption"
            sx={{
              color: "text.secondary",
            }}
          >
            {t("startedElapsed", {
              startedAt: format.timestamp(inflight.startedAt),
              elapsed: format.duration(durationSecs(inflight.startedAt) * 1000),
            })}
          </Typography>
          <RunningJobDetail jobId={inflight.jobId} />
        </Stack>
      ) : (
        <Stack
          direction="row"
          spacing={3}
          useFlexGap
          sx={{
            flexWrap: "wrap",
          }}
        >
          <SummaryMetric label={t("lastSync")}>
            <Typography variant="body2">{format.timestamp(state.lastSyncAt)}</Typography>
          </SummaryMetric>
          <SummaryMetric label={t("lastStatus")}>
            <JobStatusChip status={state.lastSyncStatus} />
          </SummaryMetric>
          <SummaryMetric label={t("totalFeedsTracked")}>
            <Typography variant="body2">{format.number(state.feedCount)}</Typography>
          </SummaryMetric>
        </Stack>
      )}
      {queuedJobId && <AdminJobLink id={queuedJobId} source="data-manager" />}
      {state.lastSyncStatus === "failed" && (
        <Alert
          severity="error"
          sx={{ mt: 1.5 }}
          action={
            <Button color="inherit" component={Link} href="/admin/data/transit?tab=credentials">
              {t("checkKeys")}
            </Button>
          }
        >
          {t("lastSyncRunFailedInspect")}
        </Alert>
      )}
    </Paper>
  );
}
