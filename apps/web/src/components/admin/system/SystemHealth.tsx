"use client";

import CheckCircleIcon from "@mui/icons-material/CheckCircle";
import ErrorIcon from "@mui/icons-material/Error";
import WarningIcon from "@mui/icons-material/Warning";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import LinearProgress from "@mui/material/LinearProgress";
import Paper from "@mui/material/Paper";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import {
  getDownloadAdminDiagnosticsReportUrl,
  listAdminActivityJobs,
  runAdminSystemDiagnostics,
} from "@openmapx/core/api-admin-sdk";
import { adminJobEvidenceSchema, storedDiagnosticChecksSchema } from "@openmapx/core/api-contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { AdminJobLink } from "@/components/admin/activity/AdminJobLink";
import {
  activityJobQueryOptions,
  useActivityClient,
} from "@/components/admin/activity/activityQueries";
import { AdminPageHeader } from "@/components/admin/shared/AdminPageHeader";
import { ErrorState } from "@/components/admin/shared/ErrorState";
import { useAdminDraftAuthority } from "@/lib/admin/AdminDraftProvider";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import { useOptionalAdminJobRegistration } from "@/lib/admin/adminJobEffects";
import { adminErrorText } from "@/lib/admin/adminRequestError";
import { browserAdminApiBase } from "@/lib/admin/browserAdminApiBase";
import { SERVICE_READ_TIMEOUT_MS, serviceOrThrow } from "@/lib/admin/serviceAdmin";
import { useAdminMutationOwner } from "@/lib/admin/useAdminMutationOwner";
import { StorageCard } from "./StorageCard";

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
  const completed = useQuery(listOptions("completed"));
  const active = useQuery(listOptions("active"));
  const succeeded = (completed.data?.jobs ?? [])
    .filter((job) => job.status === "succeeded")
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const detail = useQuery(activityJobQueryOptions(client, apiUrl, succeeded[0]?.id, "application"));
  const latest = detail.data;
  const parsedChecks = storedDiagnosticChecksSchema.safeParse({
    checks: resultMember(latest?.result, "checks"),
  });
  const checks = parsedChecks.success ? parsedChecks.data.checks : undefined;
  // Run checks leaves no report, so the newest report can lie beyond the
  // newest completed runs; page back until a succeeded report run is found.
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
  const activeId = acceptedId ?? active.data?.jobs[0]?.id;
  const running = useQuery({
    ...activityJobQueryOptions(client, apiUrl, activeId, "application"),
    retry: false,
    refetchInterval: (query) =>
      query.state.data && terminal.has(query.state.data.status) ? false : 1_000,
  });
  const busy = Boolean(activeId && (!running.data || !terminal.has(running.data.status)));

  useEffect(() => {
    if (!activeId || !running.data || !terminal.has(running.data.status)) return;
    setLastOutcome({ status: running.data.status, error: running.data.error });
    setAcceptedId(undefined);
    void queryClient.invalidateQueries({ queryKey: ["admin", "system", "health", apiUrl] });
  }, [activeId, running.data, queryClient, apiUrl]);

  const create = useMutation({
    retry: false,
    mutationFn: async (report: boolean) => {
      const executingOwner = owner;
      const accepted = await serviceOrThrow(runAdminSystemDiagnostics({ report }, { client }));
      register?.({
        client,
        apiUrl,
        jobId: accepted.jobId,
        label: t(report ? "createReport" : "runChecks"),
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
  const disabled = busy || create.isPending || !active.data || active.isError;
  const readFailed = completed.isError || detail.isError || reportSearch.isError;
  const loading = completed.isPending || (Boolean(succeeded[0]) && detail.isPending);
  const reportLoading = reportSearch.isPending;
  const downloadHref = latestReport
    ? `${browserAdminApiBase(apiUrl)}${getDownloadAdminDiagnosticsReportUrl(latestReport.job.id)}`
    : undefined;

  return (
    <Stack sx={{ gap: 2, minWidth: 0, overflowWrap: "anywhere" }}>
      <AdminPageHeader title={t("title")} subtitle={t("subtitle")} />
      <StorageCard />
      {create.isError && <ErrorState message={adminErrorText(create.error, t("submitFailed"))} />}
      {active.isError && (
        <ErrorState message={t("activeFailed")} onRetry={() => void active.refetch()} />
      )}
      {busy && (
        <Paper variant="outlined" sx={{ p: 2 }}>
          <Typography role="status">{t("running")}</Typography>
          {activeId && (
            <AdminJobLink id={activeId} source="application" returnTo="/admin/system/health" />
          )}
          <LinearProgress aria-label={t("running")} />
          {running.isError && <Alert severity="warning">{t("observationFailed")}</Alert>}
        </Paper>
      )}
      {lastOutcome && lastOutcome.status !== "succeeded" && (
        <Alert severity="error">
          {lastOutcome.error ??
            t("jobEnded", {
              statusLabel: shared("jobStatusLabel", { status: lastOutcome.status }),
            })}
        </Alert>
      )}
      {readFailed && (
        <ErrorState
          message={t("loadFailed")}
          onRetry={() => {
            void completed.refetch();
            void detail.refetch();
            void reportSearch.refetch();
          }}
        />
      )}
      <Paper component="section" variant="outlined" sx={{ p: 2 }}>
        <Stack
          direction={{ xs: "column", sm: "row" }}
          sx={{ gap: 1, justifyContent: "space-between", alignItems: { sm: "center" }, mb: 2 }}
        >
          <Typography component="h2" variant="h6">
            {t("checks")}
          </Typography>
          <Button variant="outlined" disabled={disabled} onClick={() => create.mutate(false)}>
            {t("runChecks")}
          </Button>
        </Stack>
        {loading ? (
          <Typography>{t("loading")}</Typography>
        ) : checks ? (
          <>
            {latest?.finishedAt && (
              <Typography variant="body2" sx={{ color: "text.secondary", mb: 1 }}>
                <Box
                  component="time"
                  dateTime={latest.finishedAt}
                  title={format.timestamp(latest.finishedAt)}
                >
                  {t("ran", { when: format.relative(latest.finishedAt) })}
                </Box>
              </Typography>
            )}
            <Stack component="ul" sx={{ listStyle: "none", p: 0, m: 0, gap: 1.5 }}>
              {checks.map((check) => (
                <Stack
                  component="li"
                  key={check.id}
                  direction="row"
                  sx={{ gap: 1, alignItems: "flex-start", minWidth: 0 }}
                >
                  {check.status === "pass" ? (
                    <CheckCircleIcon
                      color="success"
                      titleAccess={t("checkStatus", { status: check.status })}
                    />
                  ) : check.status === "warn" ? (
                    <WarningIcon
                      color="warning"
                      titleAccess={t("checkStatus", { status: check.status })}
                    />
                  ) : (
                    <ErrorIcon
                      color="error"
                      titleAccess={t("checkStatus", { status: check.status })}
                    />
                  )}
                  <Box sx={{ minWidth: 0 }}>
                    <Typography component="code" variant="body2">
                      {check.id}
                    </Typography>
                    <Typography variant="body2">{check.message}</Typography>
                  </Box>
                </Stack>
              ))}
            </Stack>
          </>
        ) : (
          !readFailed && (
            <Typography>
              {latest
                ? t("checksUnavailable")
                : completed.data?.jobs.length
                  ? t("noRecentChecks")
                  : t("noChecks")}
            </Typography>
          )
        )}
      </Paper>
      <Paper component="section" variant="outlined" sx={{ p: 2 }}>
        <Stack
          direction={{ xs: "column", sm: "row" }}
          sx={{ gap: 1, justifyContent: "space-between", alignItems: { sm: "center" }, mb: 2 }}
        >
          <Typography component="h2" variant="h6">
            {t("report")}
          </Typography>
          <Button variant="contained" disabled={disabled} onClick={() => create.mutate(true)}>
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
            <Typography component="h3" variant="subtitle2">
              {t("sections")}
            </Typography>
            <Typography component="ul" variant="body2" sx={{ m: 0, pl: 3 }}>
              {Object.entries(latestReport.summary.sections).map(([name, status]) => (
                <li key={name}>{t("section", { name, status })}</li>
              ))}
            </Typography>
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
            {/* A new tab keeps a refused download (429, or 404 after pruning)
                from replacing this page; a served report saves as an attachment. */}
            <Button
              component="a"
              href={downloadHref}
              target="_blank"
              rel="noopener"
              download
              variant="outlined"
              sx={{ alignSelf: "start" }}
            >
              {t("download")}
            </Button>
          </Stack>
        ) : (
          !readFailed && <Typography>{t("noReport")}</Typography>
        )}
      </Paper>
      <Typography variant="body2" sx={{ color: "text.secondary" }}>
        {t.rich("offline", { code: (chunks) => <code>{chunks}</code> })}
      </Typography>
    </Stack>
  );
}
