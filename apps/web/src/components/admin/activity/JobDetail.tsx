"use client";

import CancelIcon from "@mui/icons-material/Cancel";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Chip from "@mui/material/Chip";
import CircularProgress from "@mui/material/CircularProgress";
import LinearProgress from "@mui/material/LinearProgress";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import { cancelAdminActivityJob, unwrapAdminResponse } from "@openmapx/core/api-admin-sdk";
import {
  type AdminActivityJobSource,
  adminJobObservationSchema,
  jobLeaseHolder,
  serviceBatchResultSchema,
} from "@openmapx/core/api-contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useRef } from "react";
import { RADIUS } from "@/integration-api/runtime/theme";
import {
  ACTIVITY_READ_TIMEOUT_MS,
  activityJobQueryOptions,
  hasUnresolvedJobObservation,
  useActivityClient,
} from "@/lib/admin/activityQueries";
import { type AdminFormatters, useAdminFormat } from "@/lib/admin/adminFormat";
import { adminErrorText } from "@/lib/admin/adminRequestError";
import { jobOriginPage } from "@/lib/admin/jobOriginPages";
import { UpdateHostActions } from "../operations/UpdatePreview";
import { DataManagerJobStages } from "../shared/DataManagerJobStages";
import { JobStatusChip } from "../shared/JobStatusChip";
import { useActivityJobLabel } from "./activityJobLabel";
import { useInvalidateJobsOnStreamClose, useJobLogAutoScroll } from "./useJobDetailEffects";
import { type JobStreamConnection, useJobEventStream } from "./useJobEventStream";

/** Poll cadence used only when the event stream is unavailable. */
const POLL_INTERVAL_MS = 5_000;

function formatDuration(
  startedAt: string | null,
  finishedAt: string | null,
  format: AdminFormatters,
): string {
  if (!startedAt) return "—";
  const start = new Date(startedAt).getTime();
  const end = finishedAt ? new Date(finishedAt).getTime() : Date.now();
  return format.duration(end - start);
}

function isCancelable(status: string) {
  return status === "running" || status === "queued";
}

function isActive(status: string) {
  return isCancelable(status) || status === "cancel_pending";
}

export function JobDetail({ jobId, source }: { jobId: string; source: AdminActivityJobSource }) {
  const t = useTranslations("adminActivity");
  const tServices = useTranslations("adminServices");
  const tCommon = useTranslations("common");
  const format = useAdminFormat();
  const { apiUrl, client } = useActivityClient();
  const queryClient = useQueryClient();
  const logEndRef = useRef<HTMLDivElement>(null);

  // Application jobs stream their state; data-manager jobs are written by
  // another process and keep the query below as their only source.
  const stream = useJobEventStream(client, source === "application" ? jobId : null);
  const polling = stream.connection === "polling";

  const query = useQuery({
    ...activityJobQueryOptions(client, apiUrl, jobId, source),
    // While the stream is healthy the initial fetch still seeds the view
    // quickly; only the polling fallback keeps refetching afterwards.
    refetchInterval: (query) => {
      const job = query.state.data;
      if (!polling || !job) return false;
      // An interrupted data job is open until Data Manager has settled it.
      const open = isActive(job.status) || (job.status === "interrupted" && !job.finishedAt);
      return open || hasUnresolvedJobObservation(job.result) ? POLL_INTERVAL_MS : false;
    },
  });
  const data = stream.data ?? query.data;
  const label = useActivityJobLabel(data ? [data] : undefined);
  const isLoading = !data && query.isLoading;
  const isError = !data && query.isError;
  const connectionLabels: Record<JobStreamConnection, string | null> = {
    connecting: t("connectionConnecting"),
    live: t("connectionLive"),
    reconnecting: t("connectionReconnecting"),
    polling: t("connectionPolling"),
    closed: null,
  };
  const connectionLabel = connectionLabels[stream.connection];

  useJobLogAutoScroll(logEndRef, Boolean(data && isActive(data.status)), data);
  useInvalidateJobsOnStreamClose(stream.connection);

  const cancel = useMutation({
    mutationFn: async () =>
      unwrapAdminResponse(
        await cancelAdminActivityJob(
          jobId,
          { source },
          { client, timeoutMs: ACTIVITY_READ_TIMEOUT_MS },
        ),
      ),
    retry: false,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["admin", "jobs"] });
    },
  });

  if (isError) {
    return (
      <Typography variant="body2" color="error">
        {t("failedToLoadJobDetails")}
      </Typography>
    );
  }

  if (isLoading || !data) {
    return (
      <Box
        sx={{
          display: "flex",
          justifyContent: "center",
          py: 2,
        }}
      >
        <CircularProgress size={20} />
      </Box>
    );
  }

  const target =
    data.payload && typeof data.payload === "object" && !Array.isArray(data.payload)
      ? data.payload
      : {};
  const name =
    "region" in target && typeof target.region === "string"
      ? target.region
      : "service" in target && typeof target.service === "string"
        ? target.service
        : null;
  const result =
    data.result && typeof data.result === "object" && !Array.isArray(data.result)
      ? data.result
      : {};
  const batch = serviceBatchResultSchema.safeParse(result.serviceBatch);
  const observation = adminJobObservationSchema.safeParse(result.observation);
  const holder = observation.success && jobLeaseHolder(observation.data);
  const originPage =
    data.source === "application" && data.status === "failed"
      ? jobOriginPage(data.type, data.payload)
      : null;
  const originPageKind = data.type.startsWith("service.")
    ? "services"
    : data.type.startsWith("backup.")
      ? "backups"
      : "updates";
  const originPageLabel = t("originPage", { page: originPageKind });
  const diagnostics =
    result.diagnostics &&
    typeof result.diagnostics === "object" &&
    !Array.isArray(result.diagnostics)
      ? result.diagnostics
      : null;
  const tail = Array.isArray(diagnostics?.tail)
    ? diagnostics.tail.filter(
        (entry): entry is { stream: string; message: string } =>
          !!entry &&
          typeof entry === "object" &&
          !Array.isArray(entry) &&
          typeof entry.message === "string" &&
          typeof entry.stream === "string",
      )
    : [];
  return (
    <Stack
      sx={{
        gap: 1.5,
      }}
    >
      <Stack
        direction="row"
        sx={{
          alignItems: "center",
          gap: 1,
          flexWrap: "wrap",
        }}
      >
        <Typography component="h2" variant="subtitle1">
          {label(data)}
          {name && `: ${name}`}
        </Typography>
        <JobStatusChip status={data.status} />
        {connectionLabel && data.source === "application" && isActive(data.status) && (
          <Chip
            size="small"
            variant="outlined"
            color={stream.connection === "live" ? "success" : "default"}
            label={connectionLabel}
          />
        )}
        {data.status === "running" && (
          <Box sx={{ flexGrow: 1, maxWidth: 200 }}>
            <LinearProgress
              variant={data.progress == null ? "indeterminate" : "determinate"}
              value={data.progress ?? undefined}
              aria-label={label(data)}
            />
          </Box>
        )}
        <Typography
          variant="caption"
          sx={{
            color: "text.secondary",
          }}
        >
          {t("duration", { duration: formatDuration(data.startedAt, data.finishedAt, format) })}
        </Typography>
        {data.cancelable && data.status !== "cancel_pending" && (
          <Button
            size="small"
            color="error"
            variant="outlined"
            startIcon={<CancelIcon />}
            onClick={() => cancel.mutate()}
            disabled={cancel.isPending}
          >
            {tCommon("cancel")}
          </Button>
        )}
      </Stack>
      {cancel.isError && (
        <Alert severity="error">{adminErrorText(cancel.error, tServices("operationFailed"))}</Alert>
      )}
      {data.error && (
        <Alert severity="error" sx={{ whiteSpace: "pre-wrap" }}>
          {data.error}
        </Alert>
      )}
      {originPage && (
        <Button component={Link} href={originPage} size="small" sx={{ alignSelf: "flex-start" }}>
          {t("startAgainFrom", { page: originPageLabel })}
        </Button>
      )}
      {data.type === "data.operation.run" &&
        data.status === "succeeded" &&
        result.operation === "update" && (
          <Stack sx={{ gap: 1 }}>
            <Typography role="status" variant="body2">
              {tServices("sourceRefreshed")} {result.builds === undefined && tServices("hostBuild")}
            </Typography>
            {Array.isArray(result.builds) && Array.isArray(result.followUp) && (
              <UpdateHostActions
                builds={result.builds.filter((v): v is string => typeof v === "string")}
                followUp={result.followUp.filter((v): v is string => typeof v === "string")}
              />
            )}
          </Stack>
        )}
      {batch.success && (
        <Box role="status">
          <Typography
            variant="subtitle2"
            sx={{
              color:
                batch.data.outcome === "success"
                  ? "success.main"
                  : "var(--mui-palette-Alert-warningColor)",
            }}
          >
            {batch.data.outcome === "partial"
              ? t("partiallyCompleted")
              : batch.data.outcome === "failed"
                ? t("batchFailed")
                : t("batchCompleted")}
          </Typography>
          <Typography variant="body2">
            {t("completedServices", {
              count: batch.data.completedServiceIds.length,
              services: batch.data.completedServiceIds.join(", "),
            })}
          </Typography>
          <Typography variant="body2">
            {t("failedServices", {
              count: batch.data.failedServiceIds.length,
              services: batch.data.failedServiceIds.join(", "),
            })}
          </Typography>
          <Typography variant="body2">
            {t("skippedServices", {
              count: batch.data.skippedServiceIds.length,
              services: batch.data.skippedServiceIds.join(", "),
            })}
          </Typography>
        </Box>
      )}
      {observation.success && (
        <Typography
          role="status"
          variant="body2"
          sx={{ color: "var(--mui-palette-Alert-warningColor)" }}
        >
          {observation.data.reason === "busy"
            ? holder
              ? t("waitingForHolder", holder)
              : t("waitingForLease")
            : t("outcomeUnknownCheckingRetainedOperation")}
        </Typography>
      )}
      {tail.length > 0 && (
        <Box>
          <Typography variant="caption" sx={{ fontWeight: 600 }}>
            {t("retainedDiagnostics")}
          </Typography>
          <Box
            component="pre"
            sx={{ whiteSpace: "pre-wrap", maxHeight: 200, overflow: "auto", typography: "caption" }}
          >
            {tail.map((entry) => entry.message).join("\n")}
          </Box>
        </Box>
      )}
      {data.source === "integration-task" ? null : data.source === "data-manager" ? (
        <DataManagerJobStages
          stages={data.stages}
          emptyMessage={isActive(data.status) ? t("waitingForTheFirstStage") : undefined}
        />
      ) : (
        <Box
          sx={{
            bgcolor: "grey.900",
            borderRadius: RADIUS.card,
            p: 1.5,
            maxHeight: 300,
            overflowY: "auto",
            fontFamily: "monospace",
            typography: "caption",
          }}
        >
          {data.logs.length === 0 ? (
            <Typography variant="caption" sx={{ color: "grey.500" }}>
              {isActive(data.status) ? t("waitingForOutput") : t("noLogOutput")}
            </Typography>
          ) : (
            data.logs.map((log) => (
              <Box
                key={log.seq}
                component="div"
                sx={{ color: log.stream === "stderr" ? "error.300" : "grey.100" }}
              >
                {log.line}
              </Box>
            ))
          )}
          <div ref={logEndRef} />
        </Box>
      )}
      {data.result && Object.keys(data.result).length > 0 && (
        <Box component="details">
          <Typography component="summary" variant="subtitle2" sx={{ cursor: "pointer", py: 1 }}>
            {t("result")}
          </Typography>
          <Box
            component="pre"
            sx={(theme) => ({
              mt: 0.5,
              p: 1,
              // `grey.50` is a fixed-light hex regardless of palette mode,
              // and `theme.palette.mode` always reads "light" under our CSS-
              // variable theme. Use applyStyles("dark", …) to flip via the
              // .dark class — same fix as the compose preview block.
              bgcolor: "grey.50",
              color: "text.primary",
              ...theme.applyStyles("dark", { bgcolor: "grey.900" }),
              borderRadius: RADIUS.card,
              typography: "caption",
              overflow: "auto",
              maxHeight: 120,
            })}
          >
            {JSON.stringify(data.result, null, 2)}
          </Box>
        </Box>
      )}
    </Stack>
  );
}
