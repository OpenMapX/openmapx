"use client";

import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import LinearProgress from "@mui/material/LinearProgress";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import {
  downloadAdminDiagnosticsReport,
  getDownloadAdminDiagnosticsReportUrl,
  listAdminActivityJobs,
  runAdminSystemDiagnostics,
  unwrapAdminResponse,
} from "@openmapx/core/api-admin-sdk";
import { adminJobEvidenceSchema } from "@openmapx/core/api-contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { AdminJobLink } from "@/components/admin/activity/AdminJobLink";
import { AdminPageHeader } from "@/components/admin/shared/AdminPageHeader";
import { ErrorState } from "@/components/admin/shared/ErrorState";
import { activityJobQueryOptions, useActivityClient } from "@/lib/admin/activityQueries";
import { useAdminDraftAuthority } from "@/lib/admin/adminDraftContext";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import { useOptionalAdminJobRegistration } from "@/lib/admin/adminJobEffects";
import { adminErrorText } from "@/lib/admin/adminRequestError";
import { browserAdminApiBase } from "@/lib/admin/browserAdminApiBase";
import { SERVICE_READ_TIMEOUT_MS, serviceOrThrow } from "@/lib/admin/serviceAdmin";
import { useAdminMutationOwner } from "@/lib/admin/useAdminMutationOwner";
import { attachmentName, downloadFile } from "@/lib/downloadFile";
import { useOpensAttachments } from "@/lib/mobile/useOpensAttachments";
import { fileSaveSignal } from "@/stores/fileSaveStore";
import { HostCommand } from "../shared/HostCommand";
import { StorageCard } from "./StorageCard";
import { useDiagnosticsJobCompletion } from "./useDiagnosticsJobCompletion";

const DIAGNOSTICS_TYPE = "system.diagnostics.collect";
const REPORT_PAGE_SIZE = 50;
const REPORT_SEARCH_LIMIT = 200;
const terminal = new Set(["succeeded", "failed", "cancelled"]);

function resultMember(value: unknown, name: string): unknown {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)[name]
    : undefined;
}

export function SystemHealth() {
  const { apiUrl } = useActivityClient();
  const { generation } = useAdminDraftAuthority();
  return <HealthContent key={`${apiUrl}:${generation}`} />;
}

function HealthContent() {
  const t = useTranslations("adminSystem.health");
  const shared = useTranslations("adminShared");
  const format = useAdminFormat();
  const { apiUrl, client } = useActivityClient();
  const queryClient = useQueryClient();
  const register = useOptionalAdminJobRegistration();
  const owner = useAdminMutationOwner(client);
  const [acceptedId, setAcceptedId] = useState<string>();
  const [lastOutcome, setLastOutcome] = useState<{ status: string; error: string | null }>();
  const key = ["admin", "system", "health", apiUrl];
  const listOptions = (status: "active" | "completed") => ({
    queryKey: [...key, status],
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      serviceOrThrow(
        listAdminActivityJobs(
          { source: "application", type: DIAGNOSTICS_TYPE, status, limit: 5 },
          { client, signal, timeoutMs: SERVICE_READ_TIMEOUT_MS },
        ),
      ),
    refetchInterval: 5_000,
  });
  const active = useQuery(listOptions("active"));
  const reportSearch = useQuery({
    queryKey: [...key, "report"],
    queryFn: async ({ signal }) => {
      for (let offset = 0; offset < REPORT_SEARCH_LIMIT; offset += REPORT_PAGE_SIZE) {
        const page = await serviceOrThrow(
          listAdminActivityJobs(
            {
              source: "application",
              type: DIAGNOSTICS_TYPE,
              status: "completed",
              limit: REPORT_PAGE_SIZE,
              offset,
            },
            { client, signal, timeoutMs: SERVICE_READ_TIMEOUT_MS },
          ),
        );
        for (const job of page.jobs) {
          if (job.status !== "succeeded" || resultMember(job.payload, "report") !== true) continue;
          const found = await queryClient.fetchQuery(
            activityJobQueryOptions(client, apiUrl, job.id, "application"),
          );
          const evidence = adminJobEvidenceSchema.safeParse({
            reportSummary: resultMember(found.result, "reportSummary"),
          });
          if (evidence.success && evidence.data.reportSummary)
            return { job: found, summary: evidence.data.reportSummary };
        }
        if (page.jobs.length < REPORT_PAGE_SIZE || offset + page.jobs.length >= page.total) break;
      }
      return null;
    },
  });
  const latestReport = reportSearch.data ?? undefined;
  const sections = Object.entries(latestReport?.summary.sections ?? {});
  const unavailable = sections.filter(([, status]) => status !== "available");
  const available = sections.filter(([, status]) => status === "available");
  const activeId = acceptedId ?? active.data?.jobs[0]?.id;
  const running = useQuery({
    ...activityJobQueryOptions(client, apiUrl, activeId, "application"),
    retry: false,
    refetchInterval: (query) =>
      query.state.data && terminal.has(query.state.data.status) ? false : 1_000,
  });
  const busy = Boolean(activeId && (!running.data || !terminal.has(running.data.status)));

  useDiagnosticsJobCompletion({
    activeId,
    job: running.data,
    apiUrl,
    onSettled: (outcome) => {
      setLastOutcome(outcome);
      setAcceptedId(undefined);
    },
  });

  const create = useMutation({
    retry: false,
    mutationFn: async () => {
      const executingOwner = owner;
      const accepted = await serviceOrThrow(
        runAdminSystemDiagnostics({ report: true }, { client }),
      );
      register?.({
        client,
        apiUrl,
        jobId: accepted.jobId,
        label: t("createReport"),
        kind: DIAGNOSTICS_TYPE,
        returnTo: "/admin/system/health",
        onSettled: () => queryClient.invalidateQueries({ queryKey: key }),
      });
      if (executingOwner.active) {
        setLastOutcome(undefined);
        setAcceptedId(accepted.jobId);
      }
    },
  });
  const opensAttachments = useOpensAttachments();
  const saveReport = useMutation({
    retry: false,
    mutationFn: async (jobId: string) => {
      const signal = fileSaveSignal();
      const chunks: Uint8Array<ArrayBuffer>[] = [];
      const response = await downloadAdminDiagnosticsReport(jobId, {
        client,
        signal,
        timeoutMs: 60_000,
        onByteChunk: (chunk) => {
          chunks.push(chunk.slice());
        },
      });
      unwrapAdminResponse(response);
      const file = new Blob(chunks, { type: "application/json" });
      await downloadFile(
        file,
        attachmentName(response.headers, "openmapx-diagnostics.json"),
        signal,
      );
    },
  });
  const disabled = busy || create.isPending || !active.data || active.isError;
  const reportLoading = reportSearch.isPending;
  const downloadHref = latestReport
    ? `${browserAdminApiBase(apiUrl)}${getDownloadAdminDiagnosticsReportUrl(latestReport.job.id)}`
    : undefined;

  const hostCommand = "openmapx system diagnostics --offline";
  return (
    <Stack sx={{ gap: 2, minWidth: 0, overflowWrap: "anywhere" }}>
      <AdminPageHeader title={t("title")} subtitle={t("subtitle")} />
      <StorageCard />
      {create.isError && <ErrorState message={adminErrorText(create.error, t("submitFailed"))} />}
      {active.isError && (
        <ErrorState message={t("activeFailed")} onRetry={() => void active.refetch()} />
      )}
      {busy && (
        <Box>
          <Typography role="status">{t("running")}</Typography>
          {activeId && (
            <AdminJobLink id={activeId} source="application" returnTo="/admin/system/health" />
          )}
          <LinearProgress aria-label={t("running")} />
          {running.isError && <Alert severity="warning">{t("observationFailed")}</Alert>}
        </Box>
      )}
      {lastOutcome && lastOutcome.status !== "succeeded" && (
        <Alert severity="error">
          {lastOutcome.error ??
            t("jobEnded", {
              statusLabel: shared("jobStatusLabel", { status: lastOutcome.status }),
            })}
        </Alert>
      )}
      {reportSearch.isError && (
        <ErrorState message={t("loadFailed")} onRetry={() => void reportSearch.refetch()} />
      )}
      <Box component="section" sx={{ borderTop: 1, borderColor: "divider", pt: 2 }}>
        <Stack
          direction={{ xs: "column", sm: "row" }}
          sx={{ gap: 1, justifyContent: "space-between", alignItems: { sm: "center" }, mb: 2 }}
        >
          <Typography component="h2" variant="subtitle1">
            {t("report")}
          </Typography>
          <Button variant="contained" disabled={disabled} onClick={() => create.mutate()}>
            {t("createReport")}
          </Button>
        </Stack>
        <Typography variant="body2" sx={{ mb: 2 }}>
          {t("privacy")}
        </Typography>
        {reportLoading ? (
          <Typography>{t("loading")}</Typography>
        ) : latestReport ? (
          <Stack sx={{ gap: 1 }}>
            <Typography variant="body2">
              {t("reportCreated", {
                when: format.timestamp(latestReport.job.finishedAt),
                size: format.bytes(latestReport.summary.bytes),
              })}
            </Typography>
            {unavailable.length > 0 && (
              <Typography
                component="ul"
                variant="body2"
                sx={{
                  m: 0,
                  pl: 3,
                  color: "var(--mui-palette-Alert-warningColor)",
                  fontWeight: 600,
                }}
              >
                {unavailable.map(([name, status]) => (
                  <li key={name}>{t("section", { name, status })}</li>
                ))}
              </Typography>
            )}
            <Typography component="h3" variant="subtitle2">
              {t("omitted")}
            </Typography>
            {latestReport.summary.omitted.length ? (
              <Typography component="ul" variant="body2" sx={{ m: 0, pl: 3 }}>
                {[...new Set(latestReport.summary.omitted)].map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </Typography>
            ) : (
              <Typography variant="body2">{t("noneOmitted")}</Typography>
            )}
            {available.length > 0 && (
              <Box component="details">
                <Typography
                  component="summary"
                  variant="subtitle2"
                  sx={{ cursor: "pointer", py: 0.5 }}
                >
                  {t("availableSections", { count: available.length })}
                </Typography>
                <Typography component="ul" variant="body2" sx={{ m: 0, pl: 3 }}>
                  {available.map(([name, status]) => (
                    <li key={name}>{t("section", { name, status })}</li>
                  ))}
                </Typography>
              </Box>
            )}
            <Typography component="h3" variant="subtitle2">
              {t("logServices")}
            </Typography>
            {latestReport.summary.logServices.length ? (
              <Typography component="ul" variant="body2" sx={{ m: 0, pl: 3 }}>
                {latestReport.summary.logServices.map((service) => (
                  <li key={service}>{service}</li>
                ))}
              </Typography>
            ) : (
              <Typography variant="body2">{t("noLogs")}</Typography>
            )}
            {saveReport.isError && (
              <ErrorState message={adminErrorText(saveReport.error, t("downloadFailed"))} />
            )}
            {/* A new tab keeps a refused download (429, or 404 after pruning)
                from replacing this page; a served report saves as an attachment. */}
            <Button
              component="a"
              href={downloadHref}
              target="_blank"
              rel="noopener"
              download
              disabled={saveReport.isPending}
              onClick={(event) => {
                if (opensAttachments) return;
                event.preventDefault();
                saveReport.mutate(latestReport.job.id);
              }}
              variant="outlined"
              sx={{ alignSelf: "start" }}
            >
              {t("download")}
            </Button>
          </Stack>
        ) : (
          !reportSearch.isError && <Typography>{t("noReport")}</Typography>
        )}
      </Box>
      <Box>
        <Typography variant="body2" color="textSecondary">
          {t("hostChecks")}
        </Typography>
        <HostCommand command={hostCommand} />
      </Box>
    </Stack>
  );
}
