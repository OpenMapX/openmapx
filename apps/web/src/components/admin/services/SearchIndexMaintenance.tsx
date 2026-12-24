"use client";

import RefreshIcon from "@mui/icons-material/Refresh";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import LinearProgress from "@mui/material/LinearProgress";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import * as sdk from "@openmapx/core/api-admin-sdk";
import type { SearchIndexStatus } from "@openmapx/core/api-contracts";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import { adminJobHref } from "@/lib/admin/adminJobNavigation";
import { adminErrorText } from "@/lib/admin/adminRequestError";
import { useIndexBuild, useIndexStatus } from "./useIndexMaintenance";

export type { SearchIndexStatus };

export function canBuildSearchIndex(
  status: Pick<SearchIndexStatus, "building"> | null | undefined,
  region: string,
  pending: boolean,
): boolean {
  return region.trim().length > 0 && !pending && status?.building !== true;
}

export function resolveSearchIndexRegion(
  input: string,
  status: Pick<SearchIndexStatus, "region"> | null | undefined,
): string {
  return input.trim() || status?.region || "";
}

export function searchIndexStatusQueryKey(apiUrl: string) {
  return ["admin", "search-index", apiUrl, "status"] as const;
}

export function SearchIndexMaintenance({ apiUrl }: { apiUrl: string }) {
  return <SearchIndexMaintenanceView key={apiUrl} apiUrl={apiUrl} />;
}
function SearchIndexMaintenanceView({ apiUrl }: { apiUrl: string }) {
  const t = useTranslations("adminSearchIndex");
  const format = useAdminFormat();
  const [region, setRegion] = useState("");
  const key = searchIndexStatusQueryKey(apiUrl);
  const { client, statusQuery } = useIndexStatus(key, sdk.getApiDataManagerSearchIndexStatus);
  const status = statusQuery.data;
  const effectiveRegion = resolveSearchIndexRegion(region, status);
  const { operation, lastAcceptedJobId, confirmOpen, setConfirmOpen, error } = useIndexBuild(
    client,
    key,
    { kind: "search-index-build", region: effectiveRegion, input: region },
    (jobId) => t("queued", { jobId }),
    t("operationFailed"),
  );

  return (
    <Box
      component="section"
      sx={{ overflowWrap: "anywhere", borderTop: 1, borderColor: "divider", pt: 2 }}
    >
      <Stack direction="row" sx={{ gap: 1, alignItems: "center", flexWrap: "wrap" }}>
        <Box sx={{ flex: "1 1 32rem", minWidth: 0 }}>
          <Stack direction="row" sx={{ gap: 1, alignItems: "baseline", flexWrap: "wrap", mb: 0.5 }}>
            <Typography component="h2" variant="subtitle1">
              {t("title")}
            </Typography>
            {status && (
              <Typography
                variant="body2"
                sx={{
                  fontWeight: 600,
                  color: status.status === "failed" ? "error.main" : "text.primary",
                }}
              >
                {status.building || status.status === "building"
                  ? t("building")
                  : status.status === "failed"
                    ? t("failed")
                    : status.stale
                      ? status.sourceFingerprint &&
                        status.currentFingerprint &&
                        status.currentFingerprint !== status.sourceFingerprint
                        ? t("searchableStale")
                        : t("searchableRebuild")
                      : t("ready")}
              </Typography>
            )}
          </Stack>
          <Typography variant="body2" sx={{ color: "text.secondary" }}>
            {t("description")}
          </Typography>
        </Box>
        <Button startIcon={<RefreshIcon />} onClick={() => statusQuery.refetch()}>
          {t("refresh")}
        </Button>
        <Button
          component={Link}
          href={
            lastAcceptedJobId
              ? adminJobHref({
                  id: lastAcceptedJobId,
                  source: "application",
                  returnTo: "/admin/data/search",
                })
              : "/admin/activity"
          }
          variant="text"
        >
          {t("viewJobs")}
        </Button>
      </Stack>

      {lastAcceptedJobId && (
        <Typography variant="body2" role="status">
          {t("queued", { jobId: lastAcceptedJobId })}
        </Typography>
      )}
      {statusQuery.isError && (
        <Alert severity="error" sx={{ mt: 1.5 }}>
          {adminErrorText(statusQuery.error, t("statusUnavailable"))}
        </Alert>
      )}
      {status === null && (
        <Alert severity="info" sx={{ mt: 1.5 }}>
          {t("notPublished")}
        </Alert>
      )}
      {status?.stale && status.status === "ready" && (
        <Typography variant="body2" color="textSecondary" sx={{ mt: 1 }}>
          {t("stale")}
        </Typography>
      )}
      {status?.lastError && (
        <Alert severity="error" sx={{ mt: 1.5 }}>
          {status.lastError}
        </Alert>
      )}
      {status?.lastError && status.status === "ready" && status.publishedAt && (
        <Typography variant="body2" sx={{ mt: 1, fontWeight: 600 }}>
          {t("stillSearchable", {
            region: status.region,
            when: format.timestamp(status.publishedAt),
          })}
        </Typography>
      )}
      {status?.building && <LinearProgress aria-label={t("title")} sx={{ mt: 1.5 }} />}

      {status?.ok && (
        <Stack direction="row" sx={{ gap: 3, flexWrap: "wrap", mt: 1.5 }}>
          {[
            [t("region"), status.region ?? "—"],
            [t("places"), status.placeCount == null ? "—" : format.number(status.placeCount)],
            [t("terms"), status.termCount == null ? "—" : format.number(status.termCount)],
            [t("epoch"), status.epoch ?? "—"],
            [t("published"), format.timestamp(status.publishedAt)],
          ].map(([label, value]) => (
            <Box key={label}>
              <Typography variant="caption" sx={{ color: "text.secondary" }}>
                {label}
              </Typography>
              <Typography variant="body2" sx={{ fontWeight: 600 }}>
                {value}
              </Typography>
            </Box>
          ))}
        </Stack>
      )}

      <Stack
        direction={{ xs: "column", sm: "row" }}
        sx={{ gap: 1, mt: 2, alignItems: { sm: "center" } }}
      >
        <TextField
          label={t("region")}
          placeholder={status?.region ?? "europe/germany"}
          value={region}
          onChange={(event) => setRegion(event.target.value)}
          sx={{ minWidth: 0, flex: { sm: "0 1 20rem" } }}
        />
        <Button
          variant="contained"
          disabled={!canBuildSearchIndex(status, effectiveRegion, operation.isPending)}
          onClick={() => setConfirmOpen(true)}
        >
          {status?.stale ? t("rebuild") : t("build")}
        </Button>
      </Stack>

      <ConfirmDialog
        open={confirmOpen}
        error={error}
        title={t("confirmTitle")}
        message={t("confirmMessage", { region: effectiveRegion })}
        confirmLabel={t("startBuild")}
        loading={operation.isPending}
        onCancel={() => setConfirmOpen(false)}
        onConfirm={() => operation.mutate()}
      />
    </Box>
  );
}
