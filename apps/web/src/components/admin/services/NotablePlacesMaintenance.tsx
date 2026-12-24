"use client";

import RefreshIcon from "@mui/icons-material/Refresh";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import LinearProgress from "@mui/material/LinearProgress";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import * as sdk from "@openmapx/core/api-admin-sdk";
import type { NotablePlacesStatus } from "@openmapx/core/api-contracts";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import { adminJobHref } from "@/lib/admin/adminJobNavigation";
import { adminErrorText } from "@/lib/admin/adminRequestError";
import { useIndexBuild, useIndexStatus } from "./useIndexMaintenance";

export type { NotablePlacesStatus };

export function notablePlacesStatusQueryKey(apiUrl: string) {
  return ["admin", "notable-places", apiUrl, "status"] as const;
}

/**
 * The Wikidata index that tells search which of several namesakes is famous.
 * The data-manager builds it on its own once and refreshes it monthly; this
 * card shows what is published and lets an operator rebuild it now.
 */
export function NotablePlacesMaintenance({ apiUrl }: { apiUrl: string }) {
  return <NotablePlacesMaintenanceView key={apiUrl} apiUrl={apiUrl} />;
}
function NotablePlacesMaintenanceView({ apiUrl }: { apiUrl: string }) {
  const t = useTranslations("adminServices");
  const format = useAdminFormat();
  const key = notablePlacesStatusQueryKey(apiUrl);
  const { client, statusQuery } = useIndexStatus(key, sdk.getApiDataManagerNotablePlacesStatus);
  const status = statusQuery.data;
  const { operation, lastAcceptedJobId, confirmOpen, setConfirmOpen, error } = useIndexBuild(
    client,
    key,
    { kind: "notable-places-build" },
    (jobId) => t("notablePlacesBuildQueued", { jobId }),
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
              {t("notablePlaces")}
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
                    : t("ready")}
              </Typography>
            )}
          </Stack>
          <Typography variant="body2" sx={{ color: "text.secondary" }}>
            {t("placesCoveredByManyWikipedias")}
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
          {t("viewJobsLink")}
        </Button>
      </Stack>

      {lastAcceptedJobId && (
        <Typography variant="body2" role="status">
          {t("notablePlacesBuildQueued", { jobId: lastAcceptedJobId })}
        </Typography>
      )}
      {statusQuery.isError && (
        <Alert severity="error" sx={{ mt: 1.5 }}>
          {adminErrorText(statusQuery.error, t("statusUnavailable"))}
        </Alert>
      )}
      {status === null && (
        <Alert severity="info" sx={{ mt: 1.5 }}>
          {t("noNotablePlacesIndexIs")}
        </Alert>
      )}
      {status?.lastError && (
        <Alert severity="error" sx={{ mt: 1.5 }}>
          {status.lastError}
        </Alert>
      )}
      {status?.lastError && status.status === "ready" && status.publishedAt && (
        <Typography variant="body2" sx={{ mt: 1, fontWeight: 600 }}>
          {t("notableStillPublished", { when: format.timestamp(status.publishedAt) })}
        </Typography>
      )}
      {status?.building && <LinearProgress aria-label={t("notablePlaces")} sx={{ mt: 1.5 }} />}

      {status?.ok && (
        <Stack direction="row" sx={{ gap: 3, flexWrap: "wrap", mt: 1.5 }}>
          {[
            [t("places"), status.placeCount == null ? "—" : format.number(status.placeCount)],
            [t("names"), status.nameCount == null ? "—" : format.number(status.nameCount)],
            [
              t("minWikipedias"),
              status.minSitelinks == null ? "—" : format.number(status.minSitelinks),
            ],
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

      <Button
        variant="contained"
        sx={{ mt: 2 }}
        disabled={operation.isPending || status?.building === true}
        onClick={() => setConfirmOpen(true)}
      >
        {status?.ok ? t("rebuildNow") : t("buildNow")}
      </Button>

      <ConfirmDialog
        open={confirmOpen}
        error={error}
        title={t("buildNotablePlacesIndex")}
        message={t("downloadTheNotablePlacesFrom")}
        confirmLabel={t("startBuild")}
        loading={operation.isPending}
        onCancel={() => setConfirmOpen(false)}
        onConfirm={() => operation.mutate()}
      />
    </Box>
  );
}
