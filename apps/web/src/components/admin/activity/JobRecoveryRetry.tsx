"use client";

import Alert from "@mui/material/Alert";
import AlertTitle from "@mui/material/AlertTitle";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Typography from "@mui/material/Typography";
import { retryAdminActivityJobRecovery, unwrapAdminResponse } from "@openmapx/core/api-admin-sdk";
import { adminJobObservationSchema } from "@openmapx/core/api-contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import { adminErrorText } from "@/lib/admin/adminRequestError";
import { ACTIVITY_READ_TIMEOUT_MS, useActivityClient } from "./activityQueries";

/** An extension job whose rollback did not finish and that waits to be recovered. */
export interface PendingRecovery {
  leftBehind: readonly string[];
  /** When it is tried again on its own; null once automatic retries have ended. */
  nextAttemptAt: string | null;
}

/**
 * Whether a job is an extension change pending recovery, from its type, status
 * and result: the job runner's observation waits for recovery, and the result
 * names a rollback that did not finish.
 */
export function pendingRecovery(job: {
  type: string;
  status: string;
  result: unknown;
}): PendingRecovery | null {
  // A cancel asked for before the rollback stalled leaves it `cancel_pending`;
  // the platform still recovers it rather than ending it cancelled.
  if (
    job.type !== "extension.install" ||
    (job.status !== "running" && job.status !== "cancel_pending")
  )
    return null;
  const result = job.result as {
    observation?: unknown;
    rollback?: { outcome?: unknown; leftBehind?: unknown; nextAttemptAt?: unknown };
  } | null;
  const observation = adminJobObservationSchema.safeParse(result?.observation);
  if (!observation.success || observation.data.reason !== "recovery_required") return null;
  if (result?.rollback?.outcome !== "incomplete") return null;
  const { leftBehind, nextAttemptAt } = result.rollback;
  return {
    leftBehind: Array.isArray(leftBehind)
      ? leftBehind.filter((item): item is string => typeof item === "string")
      : [],
    nextAttemptAt:
      typeof nextAttemptAt === "string" && Number.isFinite(Date.parse(nextAttemptAt))
        ? nextAttemptAt
        : null,
  };
}

/**
 * What a job pending recovery left in place, when it is tried again, and the
 * administrator's action that tries it again at once.
 */
export function JobRecoveryRetry({
  jobId,
  recovery,
}: {
  jobId: string;
  recovery: PendingRecovery;
}) {
  const t = useTranslations("adminExtensions");
  const format = useAdminFormat();
  const { client } = useActivityClient();
  const queryClient = useQueryClient();
  const retry = useMutation({
    mutationFn: async () =>
      unwrapAdminResponse(
        await retryAdminActivityJobRecovery(jobId, { client, timeoutMs: ACTIVITY_READ_TIMEOUT_MS }),
      ),
    retry: false,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["admin", "jobs"] });
    },
  });
  return (
    <Alert severity="warning">
      <AlertTitle>{t("recoveryPendingTitle")}</AlertTitle>
      {recovery.leftBehind.length > 0 ? (
        <>
          <Typography variant="body2">{t("jobLeftBehind")}</Typography>
          <Box component="ul" sx={{ my: 0.5, pl: 2.5 }}>
            {recovery.leftBehind.map((item) => (
              <Typography
                component="li"
                variant="body2"
                key={item}
                sx={{ overflowWrap: "anywhere" }}
              >
                {item}
              </Typography>
            ))}
          </Box>
        </>
      ) : (
        <Typography variant="body2">{t("jobRollbackUnknown")}</Typography>
      )}
      <Typography variant="body2" sx={{ mt: 0.5 }}>
        {recovery.nextAttemptAt
          ? t("recoveryNextAttempt", { time: format.dateTime(recovery.nextAttemptAt) })
          : t("recoveryRetriesEnded")}
      </Typography>
      <Typography variant="body2" sx={{ mt: 0.5, overflowWrap: "anywhere" }}>
        {t("recoveryHint", { jobId })}
      </Typography>
      <Button
        size="small"
        variant="outlined"
        color="warning"
        sx={{ mt: 1 }}
        onClick={() => retry.mutate()}
        disabled={retry.isPending || retry.isSuccess}
      >
        {t("retryRecovery")}
      </Button>
      {retry.isSuccess && (
        <Typography role="status" variant="body2" sx={{ mt: 0.5 }}>
          {t("recoveryRetried")}
        </Typography>
      )}
      {retry.isError && (
        <Typography role="alert" variant="body2" sx={{ mt: 0.5, color: "error.main" }}>
          {adminErrorText(retry.error, t("recoveryRetryFailed"))}
        </Typography>
      )}
    </Alert>
  );
}
